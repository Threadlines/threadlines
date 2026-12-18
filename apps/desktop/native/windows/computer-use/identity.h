#pragma once
#include "common.h"
#include <appmodel.h>
#include <softpub.h>
#include <tlhelp32.h>
#include <wintrust.h>
#include <dwmapi.h>
#include <set>

namespace tl {
struct Metadata {
    Text filename, original, product, publisher, family, aumid, description;
};
inline bool protectedApp(Metadata const& m) {
    // A verified publisher can identify a vendor. Never ban all Microsoft or Google apps.
    auto vendor = lower(m.publisher);
    for (auto tag : {L"agilebits", L"1password", L"bitwarden", L"dashlane", L"lastpass", L"mozilla corporation",
                     L"keeper security", L"threadlines", L"brave software", L"vivaldi technologies",
                     L"the browser company", L"opera norway"})
        if (vendor.find(tag) != Text::npos) return true;

    for (auto const* item : {&m.filename, &m.original, &m.product, &m.family, &m.aumid}) {
        auto name = lower(*item);
        for (auto tag : {L"threadlines", L"chrome", L"chromium", L"msedge", L"microsoftedge",
                         L"microsoft edge", L"firefox", L"waterfox", L"palemoon", L"pale moon", L"mullvad browser", L"mullvadbrowser", L"librewolf", L"brave",
                         L"vivaldi", L"opera browser", L"operagx", L"arcbrowser", L"zen browser",
                         L"duckduckgo", L"tor browser", L"torbrowser", L"floorp", L"thorium",
                         L"thebrowsercompany", L"microsoft.microsoftedge", L"passwordsafe",
                         L"1password", L"agilebits", L"bitwarden", L"keepass", L"lastpass",
                         L"dashlane", L"enpass", L"keepersecurity", L"nordpass", L"protonpass",
                         L"proton pass", L"password manager", L"roboform", L"safeincloud", L"sticky password",
                         L"credentialui", L"credialog",
                         L"credui", L"sechealth", L"securityhealth", L"windows security", L"credential manager",
                         L"windows defender", L"authenticator", L"windows.helloface", L"lockapp",
                         L"accountscontrol", L"aad.brokerplugin", L"webaccountmanager"})
            if (name.find(tag) != Text::npos) return true;
        for (auto exe : {L"arc.exe", L"dia.exe", L"opera.exe", L"zen.exe", L"iexplore.exe", L"browser.exe",
                         L"keeper.exe", L"pwsafe.exe", L"consent.exe", L"credentialbroker.exe",
                         L"credwiz.exe", L"vaultcmd.exe", L"winlogon.exe", L"logonui.exe", L"lsass.exe",
                         L"applicationframehost.exe", L"systemsettings.exe", L"credentialuibroker.exe",
                         L"securitycenter.exe", L"credentialmanager.exe", L"useraccountcontrolsettings.exe"})
            if (name == exe) return true;
    }
    return false;
}

using Parents = std::map<DWORD, DWORD>;
inline Parents processParents() {
    handle snapshot{CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)};
    PROCESSENTRY32W entry{sizeof(entry)};
    Parents result;
    if (!snapshot || !Process32FirstW(snapshot.get(), &entry)) blocked();
    do {
        result[entry.th32ProcessID] = entry.th32ParentProcessID;
    } while (Process32NextW(snapshot.get(), &entry));
    return result;
}
inline bool belongsToOwner(DWORD pid, DWORD owner, Parents const& parents) {
    std::set<DWORD> seen;
    while (pid != 0) {
        if (pid == owner || !seen.insert(pid).second) return true;
        auto it = parents.find(pid);
        if (it == parents.end()) break;
        pid = it->second;
    }
    return false;
}
inline Text canonicalImage(DWORD pid) {
    handle process{OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid)};
    wchar_t path[32768]{};
    DWORD n = DWORD(std::size(path));
    if (!process || !QueryFullProcessImageNameW(process.get(),0,path,&n)) blocked();
    handle file{CreateFileW(path, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                            nullptr,OPEN_EXISTING,0,nullptr)};
    if (!file || file.get() == INVALID_HANDLE_VALUE) blocked();
    n = GetFinalPathNameByHandleW(file.get(),path,DWORD(std::size(path)),0);
    if (!n || n >= std::size(path)) blocked();
    return lower(path);
}

// Electron's renderer, GPU, utility and Stop windows use the owner's image.
// An intervening shell starts a separate app, subject to normal identity checks.
template<class Image>
inline bool ownerChain(DWORD pid, DWORD owner, Parents const& parents, Image image) {
    if (!pid || !owner || pid == owner || !parents.contains(pid)) return true;
    if (!belongsToOwner(pid,owner,parents)) return false;
    auto executable = image(owner);
    std::set<DWORD> seen;
    while (pid != owner) {
        if (!seen.insert(pid).second || !parents.contains(pid)) return true;
        if (image(pid) != executable) return false;
        pid = parents.at(pid);
    }
    return true;
}
inline bool isOwnerSubprocess(DWORD pid, DWORD owner, Parents const& parents, Text (*image)(DWORD) = canonicalImage) {
    auto self = GetCurrentProcessId();
    if (pid == self || (parents.contains(self) && pid == parents.at(self))) return true;
    return ownerChain(pid,owner,parents,image);
}
inline void requireNormalIntegrity(DWORD level, DWORD access) {
    if (level > SECURITY_MANDATORY_MEDIUM_RID || access)
        throw Failure{L"TARGET_ELEVATED", L"Elevated or UIAccess windows cannot be inspected."};
}
inline void checkIntegrity(HANDLE process) {
    HANDLE raw{};
    if (!OpenProcessToken(process, TOKEN_QUERY, &raw)) blocked();
    handle token{raw};
    DWORD bytes{};
    alignas(TOKEN_MANDATORY_LABEL) BYTE buffer[sizeof(TOKEN_MANDATORY_LABEL) + SECURITY_MAX_SID_SIZE]{};
    if (!GetTokenInformation(raw, TokenIntegrityLevel, buffer, sizeof(buffer), &bytes)) blocked();
    auto sid = reinterpret_cast<TOKEN_MANDATORY_LABEL*>(buffer)->Label.Sid;
    auto level = *GetSidSubAuthority(sid, *GetSidSubAuthorityCount(sid) - 1);
    DWORD access{};
    if (!GetTokenInformation(raw, TokenUIAccess, &access, sizeof(access), &bytes)) blocked();
    requireNormalIntegrity(level, access);
}

inline Text verifiedPublisher(Text const& path, HANDLE file) {
    WINTRUST_FILE_INFO info{sizeof(info)};
    info.pcwszFilePath = path.c_str();
    info.hFile = file;
    WINTRUST_DATA data{sizeof(data)};
    data.dwUIChoice = WTD_UI_NONE;
    data.fdwRevocationChecks = WTD_REVOKE_NONE;
    data.dwUnionChoice = WTD_CHOICE_FILE;
    data.pFile = &info;
    data.dwStateAction = WTD_STATEACTION_VERIFY;
    data.dwProvFlags = WTD_CACHE_ONLY_URL_RETRIEVAL;
    GUID action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    auto status = WinVerifyTrust(nullptr, &action, &data);
    Text name;
    if (status == ERROR_SUCCESS) {
        auto provider = WTHelperProvDataFromStateData(data.hWVTStateData);
        auto signer = provider ? WTHelperGetProvSignerFromChain(provider, 0, FALSE, 0) : nullptr;
        if (signer && signer->csCertChain) {
            wchar_t text[512]{};
            CertGetNameStringW(signer->pasCertChain[0].pCert, CERT_NAME_SIMPLE_DISPLAY_TYPE,
                               0, nullptr, text, 512);
            name = text;
        }
    }
    data.dwStateAction = WTD_STATEACTION_CLOSE;
    WinVerifyTrust(nullptr, &action, &data);
    return name;
}

inline Text trimmed(Text text) {
    auto space = [](wchar_t c) { return iswspace(c) != 0; };
    text.erase(text.begin(),std::find_if_not(text.begin(),text.end(),space));
    text.erase(std::find_if_not(text.rbegin(),text.rend(),space).base(),text.end());
    return text;
}
inline bool umbrellaLabel(Text name) {
    name = lower(name);
    std::erase(name, L'\u00ae');
    return name.empty() || name == L"microsoft windows operating system" || name == L"microsoft office" ||
           name == L"microsoft 365" || name == L"adobe acrobat";
}
inline Text appLabel(Metadata const& m) {
    // Unsigned executables can put any name in their version resources.
    if (m.publisher.empty()) return trimmed(m.filename);
    auto product = trimmed(m.product), description = trimmed(m.description);
    if (!umbrellaLabel(description) && (umbrellaLabel(product) || !m.family.empty())) return description;
    return product.empty() ? trimmed(m.filename) : product;
}

template<class Visit>
inline void visitVersions(Text const& path, Visit visit) {
    DWORD unused{};
    DWORD size = GetFileVersionInfoSizeW(path.c_str(), &unused);
    if (!size) return;
    if (size > 4 * 1024 * 1024) blocked();
    std::vector<BYTE> data(size);
    if (!GetFileVersionInfoW(path.c_str(), 0, size, data.data())) blocked();
    struct Translation { WORD language, page; };
    Translation* entries{};
    UINT length{};
    if (!VerQueryValueW(data.data(), L"\\VarFileInfo\\Translation",
                        reinterpret_cast<void**>(&entries), &length)) return;
    for (UINT i = 0; i < length / sizeof(Translation); ++i) {
        auto read = [&](const wchar_t* key) -> Text {
            wchar_t query[128]{};
            swprintf_s(query, L"\\StringFileInfo\\%04x%04x\\%s",
                       entries[i].language, entries[i].page, key);
            wchar_t* result{};
            UINT n{};
            if (!VerQueryValueW(data.data(), query, reinterpret_cast<void**>(&result), &n) || !n)
                return {};
            return Text(result, wcsnlen(result, n));
        };
        visit(read);
    }
}

inline void readVersion(Text const& path, Metadata& m) {
    visitVersions(path, [&](auto read) {
        m.original = read(L"OriginalFilename");
        m.product = read(L"ProductName");
        m.description = read(L"FileDescription");
        if (protectedApp(m)) blocked();
    });
}

inline Text contentHash(HANDLE file) {
    using namespace winrt::Windows::Security::Cryptography::Core;
    auto hasher = HashAlgorithmProvider::OpenAlgorithm(HashAlgorithmNames::Sha256()).CreateHash();
    LARGE_INTEGER zero{};
    check_bool(SetFilePointerEx(file, zero, nullptr, FILE_BEGIN));
    std::vector<uint8_t> buffer(128 * 1024);
    DWORD n{};
    for (;;) {
        check_bool(ReadFile(file, buffer.data(), static_cast<DWORD>(buffer.size()), &n, nullptr));
        if (!n) break;
        hasher.Append(CryptographicBuffer::CreateFromByteArray({buffer.data(), buffer.data() + n}));
    }
    return lower(CryptographicBuffer::EncodeToHexString(hasher.GetValueAndReset()).c_str());
}

struct Identity {
    DWORD pid;
    uint64_t started;
    Text bundleId, appName, publisher, image, blockId;
    bool operator==(Identity const&) const = default;
};
inline Text appId(Metadata const& m, Text const& path, Text const& session, Text const& content) {
    if (!m.family.empty()) {
        if (!lower(m.aumid).starts_with(lower(m.family) + L"!")) blocked();
        return L"win:package:" + m.aumid;
    }
    if (!m.publisher.empty()) return L"win:exe:" + hashText(m.publisher + L"\n" + path);
    return L"win:session:" + hashText(session + L"\n" + path + L"\n" + content);
}

inline Identity identify(DWORD pid, DWORD owner, Parents const& parents, Text const& session) {
    if (isOwnerSubprocess(pid, owner, parents)) blocked();
    DWORD ownSession{}, targetSession{};
    if (!ProcessIdToSessionId(owner, &ownSession) || !ProcessIdToSessionId(pid, &targetSession) ||
        targetSession != ownSession) blocked();
    handle process{OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid)};
    if (!process) {
        if (GetLastError() == ERROR_ACCESS_DENIED)
            throw Failure{L"TARGET_ELEVATED", L"Access to this process is restricted."};
        stale();
    }
    checkIntegrity(process.get());
    FILETIME created{}, exited{}, kernel{}, user{};
    if (!GetProcessTimes(process.get(), &created, &exited, &kernel, &user)) stale();
    uint64_t start = (uint64_t(created.dwHighDateTime) << 32) | created.dwLowDateTime;

    wchar_t name[32768]{};
    DWORD count = static_cast<DWORD>(std::size(name));
    if (!QueryFullProcessImageNameW(process.get(), 0, name, &count)) blocked();
    handle file{CreateFileW(name, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                            nullptr, OPEN_EXISTING, 0, nullptr)};
    if (!file || file.get() == INVALID_HANDLE_VALUE) blocked();
    DWORD n = GetFinalPathNameByHandleW(file.get(), name, static_cast<DWORD>(std::size(name)), 0);
    if (!n || n >= std::size(name)) blocked();
    Text path(name);
    Metadata m;
    m.filename = path.substr(path.find_last_of(L"\\/") + 1);
    if (protectedApp(m)) blocked();
    wchar_t package[512]{};
    UINT32 len = 512;
    auto result = GetPackageFamilyName(process.get(), &len, package);
    if (result == ERROR_SUCCESS) {
        m.family = package;
        len = 512;
        if (GetApplicationUserModelId(process.get(), &len, package) != ERROR_SUCCESS) blocked();
        m.aumid = package;
    } else if (result != APPMODEL_ERROR_NO_PACKAGE) blocked();

    m.publisher = verifiedPublisher(path, file.get());
    readVersion(path, m);
    if (protectedApp(m)) blocked();
    Text hash = m.publisher.empty() ? contentHash(file.get()) : L"";
    BY_HANDLE_FILE_INFORMATION fileInfo{};
    if (!GetFileInformationByHandle(file.get(), &fileInfo)) blocked();
    auto image = path + L"\n" + std::to_wstring(fileInfo.dwVolumeSerialNumber) + L":" +
                 std::to_wstring(fileInfo.nFileIndexHigh) + L":" +
                 std::to_wstring(fileInfo.nFileIndexLow) + L":" + hash;
    if (WaitForSingleObject(process.get(), 0) != WAIT_TIMEOUT) stale();
    auto label = appLabel(m);
    auto id = appId(m, path, session, hash);
    // A content block lasts across worker restarts. Only the session ID authorizes reads.
    auto blockId = id.starts_with(L"win:session:") ? L"win:content:" + hash : id;
    return {pid, start, id, label.substr(0, 128), m.publisher, image, blockId};
}

inline DWORD windowPid(HWND hwnd) {
    DWORD pid{};
    if (!GetWindowThreadProcessId(hwnd, &pid)) stale();
    return pid;
}
inline Text windowClass(HWND hwnd) {
    wchar_t cls[256]{};
    if (!GetClassNameW(hwnd, cls, 256)) stale();
    return cls;
}
inline bool protectedWindowClass(Text const& name) {
    auto cls = lower(name);
    return cls.find(L"credential") != Text::npos || cls.find(L"password") != Text::npos ||
           cls == L"consentux";
}
inline const Failure disabledWindow{L"TARGET_DISABLED", L"The window is disabled. Check for an open dialog."};
inline void checkWindow(HWND hwnd, DWORD pid) {
    if (windowPid(hwnd) != pid || GetAncestor(hwnd, GA_ROOT) != hwnd || !IsWindowVisible(hwnd)) stale();
    if (protectedWindowClass(windowClass(hwnd))) blocked();
    DWORD cloaked{};
    if (FAILED(DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) || cloaked)
        unavailable();
}
inline Bounds boundsOf(HWND hwnd) {
    RECT r{};
    UINT dpi = GetDpiForWindow(hwnd);
    if (!dpi || FAILED(DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &r, sizeof(r))) ||
        r.right <= r.left || r.bottom <= r.top) unavailable();
    return {r.left, r.top, r.right - r.left, r.bottom - r.top, dpi};
}
} // namespace tl
