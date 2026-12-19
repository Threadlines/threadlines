#pragma once
#include "identity.h"
#include <winrt/Windows.Data.Xml.Dom.h>

namespace tl {
inline bool launchDenied(Metadata const& m) {
    Metadata description;
    description.filename = m.description;
    if (protectedApp(m) || protectedApp(description)) return true;
    for (auto field : {&m.filename, &m.original, &m.product, &m.description, &m.family, &m.aumid}) {
        auto name = lower(trimmed(*field));
        if (name.starts_with(L"unins")) return true;
        for (auto tag : {L"uninstall", L"setup", L"installer", L"update", L"squirrel", L"crashreporter",
                         L"crash reporter", L"error reporter", L"errorreporter", L"bug reporter", L"bugreporter",
                         L"crashpad", L"setlang", L"msoadfsb", L"msoxmled",
                         L"acrobatinfo", L"eisregistration", L"elevation_service", L"elevation service",
                         L"helper", L"maintenance service"})
            if (name.find(tag) != Text::npos) return true;
        for (auto tag : {L"powershell", L"windowsterminal", L"windows terminal", L"command prompt",
                         L"script host", L"applicationframehost", L"systemsettings", L"registry editor",
                         L"task manager", L"windows explorer", L"file explorer", L"management console",
                         L"windows installer", L"control panel", L"microsoft html application host",
                         L"windows subsystem for linux", L"git bash", L"windows console host"})
            if (name.find(tag) != Text::npos) return true;
        // Package names and OriginalFilename can omit the extension.
        for (auto token : {L"cmd", L"pwsh", L"wt", L"wscript", L"cscript", L"mshta", L"rundll32",
                           L"regsvr32", L"msiexec", L"conhost", L"openconsole", L"mmc", L"regedit",
                           L"taskmgr", L"control", L"explorer", L"schtasks", L"wmic", L"forfiles",
                           L"pcalua", L"hh", L"installutil", L"msbuild", L"pythonw", L"javaw",
                           L"node", L"wsl", L"bash", L"git-bash", L"mintty", L"regedt32", L"reg",
                           L"msdt", L"cmstp", L"python", L"java", L"dotnet", L"sh",
                           L"wslhost", L"certutil", L"msconfig", L"regsvcs", L"regasm", L"msxsl"}) {
            auto pos = name.find(token);
            while (pos != Text::npos) {
                auto end = pos + wcslen(token);
                auto boundary = [](wchar_t c) { return !iswalnum(c); };
                if ((!pos || boundary(name[pos-1])) && (end == name.size() || boundary(name[end]))) return true;
                pos = name.find(token, end);
            }
        }
    }
    return false;
}

inline bool localPath(Text const& path) {
    if (path.size() < 4 || path.size() >= MAX_PATH || !iswalpha(path[0]) ||
        path.substr(1,2) != L":\\" || path.find_first_of(L"/:*?\"<>|%", 2) != Text::npos ||
        path.find(L'\0') != Text::npos || GetDriveTypeW(path.substr(0,3).c_str()) != DRIVE_FIXED) return false;
    // Reject junctions (including redirects to network shares) before descending.
    for (size_t i = 3; i < path.size();) {
        auto end = path.find(L'\\', i);
        auto part = path.substr(i, end-i);
        if (part.empty() || part.back() == L'.' || part.back() == L' ') return false;
        auto attrs = GetFileAttributesW(path.substr(0,end).c_str());
        if (attrs == INVALID_FILE_ATTRIBUTES || (attrs & FILE_ATTRIBUTE_REPARSE_POINT)) return false;
        if (end == Text::npos) return true;
        i = end + 1;
    }
    return false;
}

inline handle pinLocalFile(Text const& path) {
    if (!localPath(path)) blocked();
    handle file{CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr,
                            OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr)};
    if (!file || file.get() == INVALID_HANDLE_VALUE || GetFileType(file.get()) != FILE_TYPE_DISK) blocked();
    BY_HANDLE_FILE_INFORMATION info{};
    if (!GetFileInformationByHandle(file.get(), &info) ||
        (info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY))) blocked();
    return file;
}

inline void readImage(HANDLE file, DWORD offset, void* dst, DWORD length) {
    LARGE_INTEGER at{};
    at.QuadPart = offset;
    DWORD read{};
    if (!SetFilePointerEx(file, at, nullptr, FILE_BEGIN) ||
        !ReadFile(file, dst, length, &read, nullptr) || read != length) blocked();
}

inline void requireGuiImage(HANDLE file) {
    IMAGE_DOS_HEADER dos{};
    readImage(file, 0, &dos, sizeof(dos));
    if (dos.e_magic != IMAGE_DOS_SIGNATURE || dos.e_lfanew < LONG(sizeof(dos)) ||
        dos.e_lfanew > 1024*1024) blocked();
    DWORD signature{};
    readImage(file, dos.e_lfanew, &signature, sizeof(signature));
    IMAGE_FILE_HEADER header{};
    readImage(file, dos.e_lfanew+4, &header, sizeof(header));
    if (signature != IMAGE_NT_SIGNATURE || !header.NumberOfSections || header.NumberOfSections > 96 ||
        !(header.Characteristics & IMAGE_FILE_EXECUTABLE_IMAGE) ||
        (header.Characteristics & (IMAGE_FILE_DLL | IMAGE_FILE_SYSTEM))) blocked();
    DWORD offset = dos.e_lfanew + 4 + sizeof(header);
    WORD magic{};
    readImage(file, offset, &magic, sizeof(magic));
    auto verify = [&](auto optional) {
        if (header.SizeOfOptionalHeader != sizeof(optional)) blocked();
        readImage(file, offset, &optional, sizeof(optional));
        if (optional.Subsystem != IMAGE_SUBSYSTEM_WINDOWS_GUI || !optional.SizeOfImage ||
            !optional.AddressOfEntryPoint || optional.AddressOfEntryPoint >= optional.SizeOfImage) blocked();
    };
    if (magic == IMAGE_NT_OPTIONAL_HDR32_MAGIC) verify(IMAGE_OPTIONAL_HEADER32{});
    else if (magic == IMAGE_NT_OPTIONAL_HDR64_MAGIC) verify(IMAGE_OPTIONAL_HEADER64{});
    else blocked();
}

using winrt::Windows::Data::Xml::Dom::XmlDocument;
inline XmlDocument manifestXml(BYTE const* data, DWORD size) {
    if (!size || size > 2*1024*1024) blocked();
    winrt::Windows::Data::Xml::Dom::XmlLoadSettings settings;
    settings.ProhibitDtd(true);
    settings.ResolveExternals(false);
    XmlDocument xml;
    xml.LoadXmlFromBuffer(CryptographicBuffer::CreateFromByteArray({data, data + size}), settings);
    return xml;
}

inline void requireAsInvoker(XmlDocument const& xml) {
    auto nodes = xml.SelectNodes(L"//*[local-name()='requestedExecutionLevel']");
    if (nodes.Size() != 1 || xml.SelectSingleNode(L"//*[local-name()='autoElevate']")) blocked();
    auto level = nodes.GetAt(0).as<winrt::Windows::Data::Xml::Dom::XmlElement>();
    auto access = level.GetAttribute(L"uiAccess");
    if (level.GetAttribute(L"level") != L"asInvoker" || (!access.empty() && access != L"false")) blocked();
}

inline void checkElevation(Text const& path) {
    if (GetFileAttributesW((path + L".manifest").c_str()) != INVALID_FILE_ATTRIBUTES ||
        GetLastError() != ERROR_FILE_NOT_FOUND) blocked();
    for (auto key : {HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE}) {
        DWORD size{};
        auto status = RegGetValueW(key, L"Software\\Microsoft\\Windows NT\\CurrentVersion\\AppCompatFlags\\Layers",
                                   path.c_str(), RRF_RT_ANY, nullptr, nullptr, &size);
        if (status != ERROR_FILE_NOT_FOUND && status != ERROR_PATH_NOT_FOUND) blocked();
    }
    // Read only the process manifest. Never load code or dependencies from a candidate.
    struct Resources {
        HMODULE module;
        ~Resources() { if (module) FreeLibrary(module); }
    } image{LoadLibraryExW(path.c_str(), nullptr, LOAD_LIBRARY_AS_DATAFILE_EXCLUSIVE | LOAD_LIBRARY_AS_IMAGE_RESOURCE)};
    if (!image.module) blocked();
    auto resource = FindResourceW(image.module, MAKEINTRESOURCEW(1), RT_MANIFEST);
    if (!resource) blocked();
    auto data = LockResource(LoadResource(image.module, resource));
    if (!data) blocked();
    requireAsInvoker(manifestXml(static_cast<BYTE const*>(data), SizeofResource(image.module, resource)));
}

struct LaunchSource {
    Text path, source, family, aumid, package, displayName, shortcut, registeredPath;
    bool operator==(LaunchSource const&) const = default;
};
struct LaunchEntry {
    LaunchSource target;
    Text bundleId, appName, publisher, hash;
    bool operator==(LaunchEntry const&) const = default;

    Object info(Text const& id, bool approval = false) const {
        Object row;
        put(row,L"launchId",id);
        put(row,L"bundleId",bundleId);
        put(row,L"appName",appName);
        put(row,L"publisher",publisher);
        // Only the local approval card needs the directory (which can include the user name).
        put(row,L"resolvedTarget",approval ? target.path : target.path.substr(target.path.find_last_of(L'\\')+1));
        put(row,L"source",target.source);
        return row;
    }
};

using FileStamp = std::array<DWORD,7>;
inline FileStamp pinLaunch(LaunchSource& target, handle& file) {
    if (!lower(target.path).ends_with(L".exe")) blocked();
    file = pinLocalFile(target.path);
    wchar_t buffer[MAX_PATH+4]{};
    DWORD n = GetFinalPathNameByHandleW(file.get(), buffer, DWORD(std::size(buffer)), 0);
    if (!n || n >= std::size(buffer)) blocked();
    Text path(buffer);
    if (!path.starts_with(L"\\\\?\\") || !localPath(path.substr(4)) || !lower(path).ends_with(L".exe")) blocked();
    target.path = path.substr(4);
    BY_HANDLE_FILE_INFORMATION i{};
    if (!GetFileInformationByHandle(file.get(),&i)) blocked();
    return {i.dwVolumeSerialNumber, i.nFileIndexHigh, i.nFileIndexLow,
            i.ftLastWriteTime.dwHighDateTime, i.ftLastWriteTime.dwLowDateTime,
            i.nFileSizeHigh, i.nFileSizeLow};
}

inline LaunchEntry verifyLaunch(LaunchSource const& target, handle const& file, Text const& query, Text& search) {
    Text path = L"\\\\?\\" + target.path;
    Metadata m;
    m.filename = path.substr(path.find_last_of(L'\\')+1);
    m.product = target.displayName;
    m.family = target.family;
    m.aumid = target.aumid;
    if (launchDenied(m)) blocked();
    requireGuiImage(file.get());
    visitVersions(path, [&](auto read) {
        m.original = read(L"OriginalFilename");
        m.product = read(L"ProductName");
        m.description = read(L"FileDescription");
        if (launchDenied(m)) blocked();
    });
    // Reject nonmatches cheaply before hashing. The search hint never establishes trust.
    search = lower(m.filename + L"\n" + m.product + L"\n" + m.description + L"\n" + target.displayName);
    if (search.find(query) == Text::npos) blocked();
    m.publisher = verifiedPublisher(path,file.get());
    if (m.publisher.empty() || m.original.empty() || launchDenied(m)) blocked();
    checkElevation(target.path);
    auto label = target.displayName.empty() ? appLabel(m) : target.displayName;
    return {target, appId(m,path,{},{}), trimmed(label.substr(0,128)), m.publisher, contentHash(file.get())};
}
} // namespace tl
