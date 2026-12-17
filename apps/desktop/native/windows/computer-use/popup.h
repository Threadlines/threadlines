#pragma once
#include "identity.h"

namespace tl {
// A menu loop belongs to one GUI thread. A sibling window in the same
// process does not inherit the grant, even if it has the same title.
inline bool isOwnedPopup(HWND host, DWORD pid, HWND w) noexcept {
    try {
        DWORD hostPid{}, candidate{};
        auto thread = GetWindowThreadProcessId(host, &hostPid);
        if (!w || w == host || !thread || hostPid != pid ||
            GetWindowThreadProcessId(w, &candidate) != thread || candidate != pid || IsIconic(w)) return false;
        checkWindow(w, pid);
        auto cls = lower(windowClass(w));
        GUITHREADINFO gui{sizeof(gui)};
        if (!GetGUIThreadInfo(thread, &gui)) return false;
        if (cls == L"#32768") return gui.hwndMenuOwner == host;
        auto owner = GetWindow(w, GW_OWNER);
        if (cls == L"combolbox")
            return owner ? (owner == host || IsChild(host, owner)) : gui.hwndActive == host;
        auto style = GetWindowLongW(w, GWL_STYLE);
        return !(style & WS_CHILD) && cls != L"#32770" && owner == host && (style & WS_POPUP) &&
               !(style & (WS_CAPTION | WS_THICKFRAME)) && !GetWindowTextLengthW(w);
    } catch (...) { return false; }
}
inline std::vector<HWND> activePopups(HWND host, DWORD pid) {
    struct List { HWND host; DWORD pid; std::vector<HWND> windows; } list{host, pid, {}};
    list.windows.reserve(12);
    auto thread = GetWindowThreadProcessId(host, nullptr);
    if (!thread || windowPid(host) != pid) stale();
    EnumThreadWindows(thread, [](HWND w, LPARAM data) -> BOOL {
        auto& context = *reinterpret_cast<List*>(data);
        if (isOwnedPopup(context.host, context.pid, w)) context.windows.push_back(w);
        return context.windows.size() < 12;
    }, reinterpret_cast<LPARAM>(&list));
    if (list.windows.size() >= 12) unavailable();
    return list.windows;
}
// A frame point must never fall through to a different menu or the host
// when a dropdown moves, closes or is replaced.
struct PopupFrame {
    HWND window;
    Bounds bounds;
    bool operator==(PopupFrame const&) const = default;
};
inline std::vector<PopupFrame> popupFrames(HWND host, DWORD pid) {
    std::vector<PopupFrame> frames;
    for (auto w : activePopups(host, pid)) frames.push_back({w, boundsOf(w)});
    return frames;
}
} // namespace tl
