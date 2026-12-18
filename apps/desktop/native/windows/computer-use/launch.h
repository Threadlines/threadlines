#pragma once
#include "launchVerification.h"
#include <shlobj.h>
#include <shldisp.h>
#include <exdisp.h>
#include <shlguid.h>
#include <winrt/Windows.Management.Deployment.h>
#include <winrt/Windows.ApplicationModel.h>
#include <winrt/Windows.Storage.h>
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "uuid.lib")

namespace tl {
inline bool launchMethod(hstring const& m) {
    return m == L"installed_apps" || m == L"launch_info" || m == L"launch_app";
}
inline void validateLaunch(Request const& r) {
    for (auto const& item : r.params) {
        auto key = item.Key();
        if (r.method == L"installed_apps" && key == L"query") continue;
        if (r.method != L"installed_apps" && key == L"launchId") continue;
        if (r.method == L"launch_app" && (key == L"bind" || key == L"timeoutMs")) continue;
        invalid();
    }
    if (r.method == L"installed_apps") {
        if (r.params.GetNamedString(L"query", L"").size() > 128) invalid();
    } else if (!r.params.HasKey(L"launchId") || r.params.GetNamedString(L"launchId").size()!=36) invalid();
    if (r.method == L"launch_app") {
        if (r.params.HasKey(L"bind")) r.params.GetNamedBoolean(L"bind");
        if (integer(r.params,L"timeoutMs") > 8000) invalid();
    }
}

template<class T> com_ptr<T> launchCom(CLSID const& cls, DWORD context = CLSCTX_INPROC_SERVER) {
    com_ptr<T> object;
    check_hresult(CoCreateInstance(cls, nullptr, context, __uuidof(T), object.put_void()));
    return object;
}

inline Text linkTarget(IShellLinkW* link) {
    DWORD flags{};
    com_ptr<IShellLinkDataList> data;
    check_hresult(link->QueryInterface(__uuidof(IShellLinkDataList), data.put_void()));
    check_hresult(data->GetFlags(&flags));
    if (flags & (SLDF_RUNAS_USER | SLDF_HAS_DARWINID | SLDF_HAS_ARGS)) blocked();
    std::vector<wchar_t> args(32768);
    check_hresult(link->GetArguments(args.data(), int(args.size())));
    wchar_t path[MAX_PATH]{};
    if (args[0] || link->GetPath(path, MAX_PATH, nullptr, SLGP_RAWPATH) != S_OK ||
        !lower(path).ends_with(L".exe") || !localPath(path)) blocked();
    return path;
}

inline Text readShortcut(Text const& path) {
    auto pin = pinLocalFile(path);
    auto link = launchCom<IShellLinkW>(CLSID_ShellLink);
    check_hresult(link.as<IPersistFile>()->Load(path.c_str(), STGM_READ));
    auto before = linkTarget(link.get());
    if (link->Resolve(nullptr, SLR_NO_UI | SLR_NOSEARCH | SLR_NOTRACK | SLR_NOUPDATE) != S_OK ||
        lower(before) != lower(linkTarget(link.get()))) blocked();
    return before;
}

using Candidates = std::vector<LaunchSource>;
inline bool excludedShortcut(Text name) {
    name = lower(name);
    for (auto tag : {L"uninstall",L"remove",L"repair",L"modify",L"setup",L"readme",L"help"})
        if (name.find(tag) != Text::npos) return true;
    return false;
}

inline void menuEntries(Text const& folder, Candidates& result, int& budget, int depth = 0) {
    if (depth > 5 || budget <= 0 || !localPath(folder)) return;
    WIN32_FIND_DATAW row{};
    struct Search {
        HANDLE value;
        ~Search() { if (value != INVALID_HANDLE_VALUE) FindClose(value); }
    } search{FindFirstFileW((folder+L"\\*").c_str(), &row)};
    if (search.value == INVALID_HANDLE_VALUE) return;
    do {
        Text name = row.cFileName;
        if (name == L"." || name == L".." || row.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) continue;
        if (--budget < 0) break;
        auto path = folder + L"\\" + name;
        if (row.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) menuEntries(path,result,budget,depth+1);
        else if (lower(name).ends_with(L".lnk") && !excludedShortcut(name)) {
            try { result.push_back({readShortcut(path), L"start_menu", {}, {}, {}, {}, path}); }
            catch (Failure const&) {} catch (hresult_error const&) {}
        }
    } while (FindNextFileW(search.value,&row));
}

inline void appPaths(HKEY hive, REGSAM view, Candidates& result) {
    struct Key {
        HKEY value{};
        ~Key() { if (value) RegCloseKey(value); }
    } key;
    if (RegOpenKeyExW(hive,L"Software\\Microsoft\\Windows\\CurrentVersion\\App Paths",0,
                      KEY_READ | view,&key.value) != ERROR_SUCCESS) return;
    for (DWORD i=0; i<512; ++i) {
        wchar_t name[256]{}, value[MAX_PATH+2]{};
        DWORD n = DWORD(std::size(name)), size = sizeof(value);
        auto status = RegEnumKeyExW(key.value,i,name,&n,nullptr,nullptr,nullptr,nullptr);
        if (status == ERROR_NO_MORE_ITEMS) break;
        if (status != ERROR_SUCCESS || !lower(name).ends_with(L".exe")) continue;
        if (RegGetValueW(key.value,name,nullptr,RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ,
                         nullptr,value,&size) != ERROR_SUCCESS || size != (wcslen(value)+1)*sizeof(wchar_t)) continue;
        Text path(value);
        if (path.size()>2 && path.front()==L'"' && path.back()==L'"') path = path.substr(1,path.size()-2);
        if (lower(path).ends_with(L".exe")) result.push_back({path,L"app_paths"});
    }
}

inline void packagedEntries(XmlDocument const& xml, Text const& folder, Text const& family,
                            Text const& package, Candidates& result) {
    for (auto const& node : xml.SelectNodes(L"/*[local-name()='Package']/*[local-name()='Applications']/*[local-name()='Application']")) {
        auto app = node.as<winrt::Windows::Data::Xml::Dom::XmlElement>();
        Text exe(app.GetAttribute(L"Executable")), id(app.GetAttribute(L"Id"));
        // CoreWindow apps can be hosted by ApplicationFrameHost. Never bind that host.
        auto entry = lower(Text(app.GetAttribute(L"EntryPoint")));
        auto runtime = app.SelectSingleNode(L"@*[local-name()='RuntimeBehavior']");
        auto trust = app.SelectSingleNode(L"@*[local-name()='TrustLevel']");
        bool classic = runtime && (runtime.InnerText()==L"packagedClassicApp" || runtime.InnerText()==L"win32App");
        bool fullTrust = entry==L"windows.fulltrustapplication" && !runtime && !trust;
        if ((!fullTrust && !(entry.empty() && classic && trust && trust.InnerText()==L"mediumIL")) ||
            app.SelectSingleNode(L".//*[@AppListEntry='none']") || id.empty() ||
            !lower(exe).ends_with(L".exe") || exe.find(L"..") != Text::npos ||
            exe.find_first_of(L":/") != Text::npos || exe.front()==L'\\') continue;
        auto literal = [](auto const& node) {
            auto value = node ? trimmed(Text(node.InnerText())) : Text{};
            return lower(value).starts_with(L"ms-resource:") ? Text{} : value;
        };
        auto display = literal(app.SelectSingleNode(L"./*[local-name()='VisualElements']/@DisplayName"));
        if (display.empty()) display = literal(xml.SelectSingleNode(
            L"/*[local-name()='Package']/*[local-name()='Properties']/*[local-name()='DisplayName']"));
        result.push_back({folder+L"\\"+exe,L"package",family,family+L"!"+id,package,display});
    }
}
inline Candidates installedPackages(Text const& only = {}) {
    Candidates result;
    try {
        winrt::Windows::Management::Deployment::PackageManager manager;
        size_t count{};
        for (auto const& pkg : manager.FindPackagesForUser(L"")) {
            if (++count > 1024) break;
            try {
                Text package(pkg.Id().FullName());
                if ((!only.empty() && package != only) || pkg.IsFramework() || pkg.IsResourcePackage() ||
                    pkg.IsDevelopmentMode() || !pkg.Status().VerifyIsOK()) continue;
                Text folder(pkg.InstalledLocation().Path());
                auto manifest = pinLocalFile(folder + L"\\AppxManifest.xml");
                LARGE_INTEGER size{};
                if (!GetFileSizeEx(manifest.get(), &size) || size.QuadPart<=0 || size.QuadPart>2*1024*1024) continue;
                std::vector<BYTE> data(size.LowPart);
                readImage(manifest.get(),0,data.data(),size.LowPart);
                packagedEntries(manifestXml(data.data(),size.LowPart),folder,Text(pkg.Id().FamilyName()),package,result);
            } catch (Failure const&) {} catch (hresult_error const&) {}
        }
    } catch (hresult_error const&) {}
    return result;
}

inline Candidates launchCandidates() {
    auto result = installedPackages();
    for (auto folder : {FOLDERID_CommonPrograms,FOLDERID_Programs}) {
        wchar_t* path{};
        if (SUCCEEDED(SHGetKnownFolderPath(folder,KF_FLAG_DONT_VERIFY,nullptr,&path))) {
            Text root(path);
            CoTaskMemFree(path);
            int budget = 1024;
            menuEntries(root,result,budget);
        }
    }
    for (auto hive : {HKEY_LOCAL_MACHINE,HKEY_CURRENT_USER})
        for (auto view : {KEY_WOW64_32KEY, KEY_WOW64_64KEY}) appPaths(hive,view,result);
    return result;
}

class LaunchCatalog {
    // Only discovery may use the file stamp. Approval and activation both
    // reopen the file and compare the full verified entry, including its hash.
    struct Cached { FileStamp stamp; LaunchEntry entry; Text search; };
    std::map<Text,Cached> cache;
    std::deque<std::pair<Text,LaunchEntry>> entries;
    Text remember(LaunchEntry const& entry) {
        auto old = std::find_if(entries.begin(),entries.end(),[&](auto const& pair) {
            return pair.second.bundleId == entry.bundleId;
        });
        auto id = old != entries.end() && old->second == entry ? old->first : uuid();
        if (old != entries.end()) entries.erase(old);
        if (entries.size() >= 512) entries.pop_front();
        entries.emplace_back(id,entry);
        return id;
    }
public:
    Object discover(Candidates const& candidates, Text const& query, std::function<void()> const& check) {
        std::set<Text> seen, packaged, ids;
        Array apps;
        auto needle = lower(query);
        for (auto const& source : candidates) {
            check();
            if (apps.Size() >= 100) break;
            try {
                handle file;
                auto target = source;
                if (target.registeredPath.empty()) target.registeredPath = target.path;
                auto stamp = pinLaunch(target,file);
                auto path = lower(target.path);
                // Distinct package entry points can share a host executable.
                // Skip its plain exe registrations, never another app ID.
                if (!target.aumid.empty()) packaged.insert(path);
                else if (packaged.contains(path)) continue;
                auto key = path + L"\n" + lower(target.aumid);
                if (!seen.insert(key).second) continue;
                auto hit = cache.find(key);
                if (hit == cache.end() || hit->second.stamp != stamp || hit->second.entry.target != target) {
                    Text search;
                    auto entry = verifyLaunch(target,file,needle,search);
                    if (cache.size() >= 512) cache.erase(cache.begin());
                    hit = cache.insert_or_assign(key,Cached{stamp,entry,search}).first;
                }
                auto const& entry = hit->second.entry;
                if (hit->second.search.find(needle) != Text::npos && ids.insert(entry.bundleId).second)
                    apps.Append(entry.info(remember(entry)));
            } catch (Failure const&) {} catch (hresult_error const&) {}
        }
        Object result;
        result.SetNamedValue(L"apps",apps);
        return result;
    }
    void checkRegistration(LaunchSource const& target) const {
        // Compare the registered spelling first, then resolve it again.
        // A shortcut may use an 8.3 name or a drive alias that has since moved.
        auto matches = [&](Text const& path) {
            if (lower(path) != lower(target.registeredPath)) return false;
            LaunchSource current{path};
            handle file;
            pinLaunch(current,file);
            return current.path == target.path;
        };
        if (!target.package.empty()) {
            auto registered = installedPackages(target.package);
            if (std::none_of(registered.begin(),registered.end(),[&](LaunchSource const& item) {
                return item.aumid == target.aumid && item.displayName == target.displayName && matches(item.path);
            })) stale();
        } else if (!target.shortcut.empty()) {
            if (!matches(readShortcut(target.shortcut))) stale();
        } else if (target.source == L"app_paths") {
            Candidates registered;
            for (auto hive : {HKEY_LOCAL_MACHINE,HKEY_CURRENT_USER})
                for (auto view : {KEY_WOW64_32KEY, KEY_WOW64_64KEY}) appPaths(hive,view,registered);
            if (std::none_of(registered.begin(),registered.end(),[&](auto const& item) {
                return matches(item.path);
            })) stale();
        }
    }
    LaunchEntry lookup(Text const& id, handle& file) const {
        auto it = std::find_if(entries.begin(),entries.end(),[&](auto const& pair){ return pair.first==id; });
        if (it == entries.end()) stale();
        auto const& saved = it->second;
        checkRegistration(saved.target);
        auto target = saved.target;
        pinLaunch(target,file);
        Text search;
        auto fresh = verifyLaunch(target,file,{},search);
        if (fresh != saved) stale();
        return fresh;
    }
};

inline com_ptr<IShellDispatch2> shellFromView(IDispatch* view) {
    com_ptr<::IServiceProvider> provider;
    check_hresult(view->QueryInterface(__uuidof(::IServiceProvider), provider.put_void()));
    com_ptr<IShellBrowser> browser;
    check_hresult(provider->QueryService(SID_STopLevelBrowser, IID_PPV_ARGS(browser.put())));
    com_ptr<IShellView> folder;
    check_hresult(browser->QueryActiveShellView(folder.put()));
    com_ptr<IDispatch> background, app;
    check_hresult(folder->GetItemObject(SVGIO_BACKGROUND, IID_PPV_ARGS(background.put())));
    check_hresult(background.as<IShellFolderViewDual>()->get_Application(app.put()));
    return app.as<IShellDispatch2>();
}

inline com_ptr<IShellDispatch2> explorerShell(DWORD explorer) {
    auto windows = launchCom<IShellWindows>(CLSID_ShellWindows,CLSCTX_LOCAL_SERVER);
    VARIANT desktop{}, empty{};
    desktop.vt = VT_I4;
    desktop.lVal = CSIDL_DESKTOP;
    long hwnd{};
    com_ptr<IDispatch> view;
    if (windows->FindWindowSW(&desktop,&empty,SWC_DESKTOP,&hwnd,SWFO_NEEDDISPATCH,view.put())==S_OK &&
        view && hwnd && windowPid(reinterpret_cast<HWND>(LongToHandle(hwnd)))==explorer) {
        try { return shellFromView(view.get()); } catch (hresult_error const&) {}
    }
    // Some sessions expose a folder view but no desktop view. Only use an
    // existing folder in the same Explorer process, never an in-process shell.
    long count{};
    check_hresult(windows->get_Count(&count));
    for (long i=0; i<count && i<64; ++i) {
        VARIANT index{};
        index.vt = VT_I4;
        index.lVal = i;
        com_ptr<IDispatch> item;
        if (windows->Item(index,item.put()) != S_OK || !item) continue;
        auto browser = item.try_as<IWebBrowserApp>();
        SHANDLE_PTR window{};
        if (!browser || FAILED(browser->get_HWND(&window))) continue;
        auto folder = reinterpret_cast<HWND>(window);
        try {
            if (folder && windowPid(folder)==explorer && windowClass(folder)==L"CabinetWClass")
                return shellFromView(item.get());
        } catch (Failure const&) {} catch (hresult_error const&) {}
    }
    throw Failure{L"LAUNCH_UNAVAILABLE",L"Open File Explorer on this PC and try again."};
}

struct Activation {
    DWORD explorer{};
    handle process;
    com_ptr<IShellDispatch2> shell;
    com_ptr<IApplicationActivationManager> manager;
    Activation(LaunchSource const& target, DWORD owner) {
        if (!target.aumid.empty()) {
            manager = launchCom<IApplicationActivationManager>(CLSID_ApplicationActivationManager,CLSCTX_LOCAL_SERVER);
            return;
        }
        auto desktop = GetShellWindow();
        if (!desktop) throw Failure{L"LAUNCH_UNAVAILABLE",L"File Explorer is unavailable."};
        explorer = windowPid(desktop);
        process.attach(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE,FALSE,explorer));
        wchar_t root[MAX_PATH]{}, image[MAX_PATH]{};
        DWORD n = MAX_PATH, session{}, own{};
        if (!process || !GetWindowsDirectoryW(root,MAX_PATH) ||
            !QueryFullProcessImageNameW(process.get(),0,image,&n) ||
            lower(image)!=lower(Text(root)+L"\\explorer.exe") ||
            !ProcessIdToSessionId(owner,&own) || !ProcessIdToSessionId(explorer,&session) ||
            session != own || belongsToOwner(explorer,owner,processParents())) blocked();
        checkIntegrity(process.get());
        shell = explorerShell(explorer);
    }
    DWORD run(LaunchSource const& target, std::function<void()> const& commit) const {
        DWORD pid{};
        if (manager) {
            commit();
            check_hresult(manager->ActivateApplication(target.aumid.c_str(),nullptr,AO_NONE,&pid));
            if (!pid) throw uncertain;
            return pid;
        }
        if (!shell || WaitForSingleObject(process.get(),0)!=WAIT_TIMEOUT ||
            windowPid(GetShellWindow())!=explorer) blocked();
        struct String {
            BSTR value;
            explicit String(Text const& str) : value(SysAllocString(str.c_str())) { if (!value) blocked(); }
            ~String() { SysFreeString(value); }
        } exe(target.path), parent(target.path.substr(0,target.path.find_last_of(L'\\'))), open(L"open");
        VARIANT args{}, directory{}, verb{}, show{};
        directory.vt = verb.vt = VT_BSTR;
        directory.bstrVal = parent.value;
        verb.bstrVal = open.value;
        show.vt = VT_I4;
        show.lVal = SW_SHOWNORMAL;
        commit();
        check_hresult(shell->ShellExecute(exe.value,args,directory,verb,show));
        return 0; // Explorer does not return a PID.
    }
};

inline bool newLaunchProcess(DWORD pid, DWORD expected, DWORD explorer, Parents const& parents, Parents const& prior) {
    if (!pid || prior.contains(pid) || !parents.contains(pid)) return false;
    return expected ? pid == expected : explorer && parents.at(pid) == explorer;
}

inline Object launchResult(const wchar_t* reason = nullptr) {
    Object result;
    flag(result,L"launched",true);
    flag(result,L"bound",false);
    if (reason) put(result,L"reason",reason);
    return result;
}
} // namespace tl
