#pragma once
#include "inputMonitor.h"
#include <mutex>

namespace tl {
inline bool foregroundMethod(hstring const& m) {
    return m == L"foreground_click" || m == L"foreground_scroll" || m == L"foreground_drag" ||
           m == L"foreground_press" || m == L"foreground_type" || m == L"foreground_app";
}

inline LONG absoluteAxis(int coordinate, int origin, int extent) {
    auto offset = int64_t(coordinate) - origin;
    if (extent <= 0 || extent > 65536 || offset < 0 || offset >= extent) invalid();
    return LONG((offset * 65536 + 32768) / extent);
}
inline POINT logicalPoint(Bounds b, Object const& point) {
    double x = point.GetNamedNumber(L"x") * b.scale();
    double y = point.GetNamedNumber(L"y") * b.scale();
    if (!(x >= 0 && y >= 0 && x < b.width && y < b.height)) invalid();
    return {b.x + LONG(x), b.y + LONG(y)};
}
inline INPUT mouseInput(DWORD flags, DWORD data = 0) {
    INPUT i{};
    i.type = INPUT_MOUSE;
    i.mi.dwFlags = flags;
    i.mi.mouseData = data;
    i.mi.dwExtraInfo = inputTag();
    return i;
}
inline INPUT moveInput(POINT p) {
    auto i = mouseInput(MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | MOUSEEVENTF_MOVE |
                        MOUSEEVENTF_MOVE_NOCOALESCE);
    i.mi.dx = absoluteAxis(p.x, GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_CXVIRTUALSCREEN));
    i.mi.dy = absoluteAxis(p.y, GetSystemMetrics(SM_YVIRTUALSCREEN), GetSystemMetrics(SM_CYVIRTUALSCREEN));
    return i;
}
inline INPUT keyInput(WORD vk, WORD unicode = 0) {
    INPUT i{};
    i.type = INPUT_KEYBOARD;
    i.ki.wVk = vk;
    i.ki.wScan = unicode;
    if (unicode) i.ki.dwFlags = KEYEVENTF_UNICODE;
    else if ((vk >= VK_PRIOR && vk <= VK_DOWN) || vk == VK_DELETE) i.ki.dwFlags = KEYEVENTF_EXTENDEDKEY;
    i.ki.dwExtraInfo = inputTag();
    return i;
}
inline INPUT releaseInput(INPUT down) {
    if (down.type == INPUT_KEYBOARD) down.ki.dwFlags |= KEYEVENTF_KEYUP;
    else down.mi.dwFlags = down.mi.dwFlags == MOUSEEVENTF_LEFTDOWN ? MOUSEEVENTF_LEFTUP : MOUSEEVENTF_RIGHTUP;
    return down;
}
inline unsigned inputKey(INPUT const& i) {
    if (i.type == INPUT_KEYBOARD) return i.ki.wVk ? i.ki.wVk : VK_PACKET;
    if (i.mi.dwFlags & (MOUSEEVENTF_LEFTDOWN | MOUSEEVENTF_LEFTUP)) return VK_LBUTTON;
    if (i.mi.dwFlags & (MOUSEEVENTF_RIGHTDOWN | MOUSEEVENTF_RIGHTUP)) return VK_RBUTTON;
    return 0;
}
using Batch = std::vector<INPUT>;
inline Batch shortcut(Text const& key) {
    static const std::map<Text, WORD> allowed{
        {L"enter", VK_RETURN}, {L"tab", VK_TAB}, {L"escape", VK_ESCAPE}, {L"space", VK_SPACE},
        {L"backspace", VK_BACK}, {L"delete", VK_DELETE}, {L"home", VK_HOME}, {L"end", VK_END},
        {L"left", VK_LEFT}, {L"right", VK_RIGHT}, {L"up", VK_UP}, {L"down", VK_DOWN},
        {L"pageup", VK_PRIOR}, {L"pagedown", VK_NEXT}
    };
    auto name = lower(key);
    if (name == L"arrowdown" || name == L"arrowup" || name == L"arrowleft" || name == L"arrowright") name.erase(0, 5);
    if (name == L"shift+tab") {
        auto shift = keyInput(VK_LSHIFT), tab = keyInput(VK_TAB);
        return {shift, tab, releaseInput(tab), releaseInput(shift)};
    }
    auto it = allowed.find(name);
    if (it == allowed.end()) throw unsupported;
    auto down = keyInput(it->second);
    return {down, releaseInput(down)};
}
inline void validateTyping(Text const& text) {
    if (text.empty() || text.size() > 1024) invalid();
    bool pair = false;
    for (wchar_t c : text) {
        if (c < 32 || (c >= 127 && c <= 159) || c == 0x2028 || c == 0x2029 ||
            pair != (c >= 0xdc00 && c <= 0xdfff)) throw unsupported;
        pair = c >= 0xd800 && c <= 0xdbff;
    }
    if (pair) invalid();
}

// Only this object owns injected downs. The pump never takes this mutex.
// Successful key chords and clicks leave no state between calls. A short
// SendInput return must unwind the prefix, including a lone modifier.
class InputState {
    std::mutex gate;
    std::shared_ptr<Activity> current;
    std::array<INPUT, 4> held{};
    size_t count{};
    HWND dragRoot{}, dragSource{};
    DWORD dragPid{};
    void cancelDrag() const {
        if (!dragRoot) return;
        GUITHREADINFO gui{sizeof(GUITHREADINFO)};
        auto thread = GetWindowThreadProcessId(dragSource, nullptr);
        auto belongs = [&](HWND window) {
            DWORD pid{};
            return window && GetWindowThreadProcessId(window, &pid) && pid == dragPid &&
                   GetAncestor(window, GA_ROOT) == dragRoot;
        };
        // A drag loop may transfer capture to a separate top-level window.
        // Keep cancellation inside the approved host even then.
        auto source = thread && GetGUIThreadInfo(thread, &gui) && belongs(gui.hwndCapture) ?
                      gui.hwndCapture : dragSource;
        if (belongs(source)) {
            // Ask the original control to abandon capture before releasing
            // the button. Never send Escape to an unrelated foreground app.
            DWORD_PTR result{};
            SendMessageTimeoutW(source, WM_CANCELMODE, 0, 0, SMTO_ABORTIFHUNG | SMTO_ERRORONEXIT,
                                40, &result);
        }
    }
    using Sink = UINT (WINAPI *)(UINT, INPUT*, int);
    Sink inject;
    void track(INPUT const& i) {
        auto key = inputKey(i);
        if (!key) return;
        bool up = i.type == INPUT_KEYBOARD ? (i.ki.dwFlags & KEYEVENTF_KEYUP) != 0 :
            (i.mi.dwFlags & (MOUSEEVENTF_LEFTUP | MOUSEEVENTF_RIGHTUP)) != 0;
        if (!up) held[count++] = i;
        else if (count && inputKey(held[count-1]) == key) --count;
    }
    bool releaseLocked() {
        while (count) {
            auto up = releaseInput(held[count-1]);
            if (current && current->overlapping[inputKey(up)]) { --count; continue; }
            if (inputKey(up) == VK_LBUTTON) cancelDrag();
            if (current && current->overlapping[inputKey(up)]) { --count; continue; }
            if (inject(1, &up, sizeof(INPUT)) != 1) return false;
            --count;
        }
        return true;
    }
public:
    InputHistory history;
    std::atomic<uint64_t> epoch{};
    std::atomic<bool> sent{};
    explicit InputState(Sink sink = SendInput) : inject(sink) {}
    void check(uint64_t ticket, Activity const& a) const {
        if (a.taken) throw takeover;
        if (a.failed || (a.armed && !a.healthy(GetTickCount64()))) throw monitorLost;
        if (epoch != ticket) throw cancelled;
    }
    void begin(uint64_t ticket, std::shared_ptr<Activity> a) {
        std::lock_guard guard(gate);
        if (epoch != ticket) throw cancelled;
        if (!releaseLocked()) throw uncertain;
        dragRoot = dragSource = nullptr;
        current = std::move(a);
    }
    void setDragSource(HWND root, DWORD pid, HWND source) {
        std::lock_guard guard(gate);
        dragRoot = root;
        dragPid = pid;
        dragSource = source;
    }
    void send(uint64_t ticket, Batch batch) {
        std::lock_guard guard(gate);
        if (!current || batch.empty() || batch.size() + count > held.size()) invalid();
        for (auto& i : batch) current->watching[inputKey(i)] = true;
        check(ticket, *current);
        sent = true;
        auto n = inject(UINT(batch.size()), batch.data(), sizeof(INPUT));
        for (UINT j = 0; j < n; ++j) track(batch[j]);
        if (!count)
            for (auto& i : batch) current->watching[inputKey(i)] = false;
        if (n != batch.size()) {
            releaseLocked();
            throw uncertain;
        }
    }
    bool cancel() {
        ++epoch;
        std::lock_guard guard(gate);
        return releaseLocked();
    }
    bool poll() {
        std::lock_guard guard(gate);
        if (!current) return false;
        if (current->armed && !current->healthy(GetTickCount64())) current->failed = true;
        if (!current->taken && !current->failed) return false;
        releaseLocked();
        return true;
    }
    bool finish() {
        std::lock_guard guard(gate);
        if (!releaseLocked()) return false;
        current.reset();
        return true;
    }
};
} // namespace tl
