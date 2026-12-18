#pragma once
#include "identity.h"

namespace tl {
// This exception applies only to the descendants of a pinned foreground host.
// Neither enumeration nor approval uses it.
inline bool webViewIdentity(Text const& name, Text const& publisher, std::vector<Text> const& originals) {
    constexpr auto exe = L"msedgewebview2.exe";
    return lower(name) == exe && lower(publisher) == L"microsoft corporation" &&
           !originals.empty() && std::all_of(originals.begin(), originals.end(),
               [=](Text const& original) { return lower(original) == exe; });
}

inline void verifyWebViewImage(Text const& image) {
    // Deny writes and replacement while the version resource and signer are checked.
    handle file{CreateFileW(image.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, 0, nullptr)};
    if (!file || file.get() == INVALID_HANDLE_VALUE) blocked();
    wchar_t buffer[32768]{};
    DWORD n = GetFinalPathNameByHandleW(file.get(), buffer, static_cast<DWORD>(std::size(buffer)), 0);
    if (!n || n >= std::size(buffer)) blocked();
    Text path(buffer);
    auto name = path.substr(path.find_last_of(L"\\/") + 1);
    if (lower(name) != L"msedgewebview2.exe") blocked();
    auto publisher = verifiedPublisher(path, file.get());
    std::vector<Text> originals;
    visitVersions(path, [&](auto read) { originals.push_back(read(L"OriginalFilename")); });
    if (!webViewIdentity(name, publisher, originals)) blocked();
}

inline std::vector<DWORD> webViewChain(DWORD child, DWORD host, DWORD owner, Parents const& parents,
                                       Text (*image)(DWORD) = canonicalImage) {
    if (!host || !owner || !parents.contains(host) || host == owner || isOwnerSubprocess(child, owner, parents, image)) blocked();
    std::vector<DWORD> chain;
    for (auto pid = child; pid != host; ) {
        auto it = parents.find(pid);
        if (!pid || pid == owner || it == parents.end() || chain.size() >= 8) blocked();
        chain.push_back(pid);
        pid = it->second;
    }
    std::reverse(chain.begin(), chain.end());
    return chain;
}

template<class Verify>
inline void checkWebViewChain(std::vector<DWORD> const& chain, uint64_t parentStarted, Verify verify) {
    for (auto pid : chain) {
        auto start = verify(pid);
        if (start < parentStarted) blocked();
        parentStarted = start;
    }
}

class EmbeddedWebView {
    struct Pin {
        handle process;
        uint64_t started;
    };
    DWORD owner, host;
    uint64_t hostStarted;
    std::map<DWORD, Pin> verified;

    Pin pin(DWORD pid) const {
        handle process{OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid)};
        DWORD session{}, own{};
        if (!process || WaitForSingleObject(process.get(), 0) != WAIT_TIMEOUT ||
            !ProcessIdToSessionId(owner, &own) || !ProcessIdToSessionId(pid, &session) ||
            session != own) blocked();
        checkIntegrity(process.get());
        FILETIME birth{}, exit{}, kernel{}, user{};
        if (!GetProcessTimes(process.get(), &birth, &exit, &kernel, &user)) blocked();
        auto start = (uint64_t(birth.dwHighDateTime) << 32) | birth.dwLowDateTime;
        wchar_t path[32768]{};
        DWORD count = static_cast<DWORD>(std::size(path));
        if (!QueryFullProcessImageNameW(process.get(), 0, path, &count)) blocked();
        verifyWebViewImage(path);
        if (WaitForSingleObject(process.get(), 0) != WAIT_TIMEOUT) blocked();
        return {std::move(process), start};
    }
public:
    EmbeddedWebView(DWORD owner, DWORD host, uint64_t started)
        : owner(owner), host(host), hostStarted(started) {}

    bool allow(DWORD child) {
        try {
            if (!verified.contains(child)) {
                auto chain = webViewChain(child, host, owner, processParents());
                checkWebViewChain(chain, hostStarted, [&](DWORD pid) {
                    if (!verified.contains(pid)) verified.emplace(pid, pin(pid));
                    return verified.at(pid).started;
                });
                // The first snapshot preceded OpenProcess. Check the chain again
                // with all its PIDs pinned before trusting it for this action.
                if (webViewChain(child, host, owner, processParents()) != chain) blocked();
            }
            for (auto const& [pid, item] : verified)
                if (WaitForSingleObject(item.process.get(), 0) != WAIT_TIMEOUT) return false;
            return verified.contains(child);
        } catch (Failure const&) {
            verified.clear();
            return false;
        }
    }
};
} // namespace tl
