#pragma once
#include "common.h"
#include <atomic>
#include <thread>

namespace tl {
inline const Failure takeover{L"USER_TOOK_CONTROL", L"Input stopped because someone took control."};
inline const Failure monitorLost{L"MONITOR_UNAVAILABLE", L"Windows input monitoring is unavailable."};
inline const Failure cancelled{L"ABORTED", L"Foreground control stopped."};

// Windows truncates SendInput dwExtraInfo to 32 bits in MOUSE_INPUT_DATA and
// KEYBOARD_INPUT_DATA before delivering it to low-level hooks.
inline ULONG_PTR inputTag() {
    static const auto tag = ULONG_PTR(CryptographicBuffer::GenerateRandomNumber() | 1);
    return tag;
}

// Extend the OS's 32-bit input time against the current boot clock.
// Only an exact match with a tagged hook event may skip the user pause.
struct InputHistory {
    ULONGLONG synthetic{}, human{};
    ULONGLONG lastHuman(ULONGLONG now, DWORD tick) const {
        auto age = DWORD(DWORD(now) - tick);
        if (age > now || age > UINT32_MAX-1500) return now;
        auto recent = now - age;
        return synthetic && synthetic == recent ? human : std::max(human,recent);
    }
    ULONGLONG read() const {
        LASTINPUTINFO info{sizeof(info)};
        if (!GetLastInputInfo(&info)) return GetTickCount64();
        return lastHuman(GetTickCount64(),info.dwTime);
    }
};

// Only the pump updates motion accumulators. A physical down overlapping a
// synthetic hold transfers ownership to the user. Never store a key stream.
struct Activity {
    const ULONG_PTR tag = inputTag();
    std::atomic<ULONGLONG> beat{}, last{}, synthetic{};
    std::atomic<bool> armed{}, taken{}, failed{};
    std::atomic<int> radius{12};
    // Only keys in the current synthetic batch are watched.
    std::array<std::atomic<bool>, 256> watching{}, overlapping{};
    POINT anchor{};
    long long dx{}, dy{};
    bool anchored{};

    bool healthy(ULONGLONG now) const {
        auto sample = beat.load();
        return !failed && sample && now <= sample + 250;
    }
    void signal(unsigned key = 0) {
        if (key && key < watching.size() && watching[key]) overlapping[key] = true;
        last = GetTickCount64();
        if (armed) taken = true;
    }
    bool own(bool injected, ULONG_PTR extra) const { return injected && extra == tag; }
    void motion(long long x, long long y) {
        auto r = radius.load();
        if (std::abs(x) > r || std::abs(y) > r || x*x + y*y > r*r) {
            signal();
            dx = dy = 0;
            anchored = false;
        }
    }
    void tagged(DWORD tick) {
        auto now = GetTickCount64();
        auto age = DWORD(DWORD(now)-tick);
        synthetic = age <= 250 && age <= now ? now-age : 0;
    }
    void mouse(UINT message, MSLLHOOKSTRUCT const& e) {
        bool injected = (e.flags & LLMHF_INJECTED) != 0;
        if (own(injected, e.dwExtraInfo)) {
            tagged(e.time);
            if (message == WM_MOUSEMOVE) { anchor = e.pt; anchored = true; }
            return;
        }
        last = GetTickCount64();
        if (injected || message != WM_MOUSEMOVE) {
            signal(message == WM_LBUTTONDOWN ? VK_LBUTTON :
                   message == WM_RBUTTONDOWN ? VK_RBUTTON : 0);
        } else if (!anchored) {
            anchor = e.pt;
            anchored = true;
        } else motion(int64_t(e.pt.x) - anchor.x, int64_t(e.pt.y) - anchor.y);
    }
    void keyboard(KBDLLHOOKSTRUCT const& e) {
        if (own((e.flags & LLKHF_INJECTED) != 0, e.dwExtraInfo)) tagged(e.time);
        else signal(e.flags & LLKHF_UP ? 0 : e.vkCode);
    }
    void raw(HRAWINPUT input) {
        RAWINPUT data{};
        UINT size = sizeof(data);
        if (GetRawInputData(input, RID_INPUT, &data, &size, sizeof(RAWINPUTHEADER)) == UINT(-1)) {
            failed = true;
            return;
        }
        deviceInput(data);
    }
    void deviceInput(RAWINPUT const& data) {
        // A null device can be a synthetic echo or a precision touchpad.
        // Classify those in the hooks, which have the full tag and flags.
        if (!data.header.hDevice) return;
        last = GetTickCount64();
        if (data.header.dwType == RIM_TYPEKEYBOARD) {
            signal();
        } else if (data.header.dwType == RIM_TYPEMOUSE) {
            auto& m = data.data.mouse;
            if (m.usButtonFlags) signal(m.usButtonFlags & RI_MOUSE_LEFT_BUTTON_DOWN ? VK_LBUTTON :
                                        m.usButtonFlags & RI_MOUSE_RIGHT_BUTTON_DOWN ? VK_RBUTTON : 0);
            // Absolute devices report normalized positions. The mouse hook
            // measures their screen displacement instead of adding positions.
            if (!(m.usFlags & MOUSE_MOVE_ABSOLUTE)) {
                dx += m.lLastX;
                dy += m.lLastY;
                motion(dx, dy);
            }
        }
    }
};

template<class F> bool anyKeyDown(F read) {
    for (int key = 1; key <= 254; ++key)
        if (read(key) & 0x8000) return true;
    return false;
}

inline bool anyKeyDown() { return anyKeyDown(GetAsyncKeyState); }
class InputMonitor {
    static inline thread_local Activity* events{};
    Activity& state;
    InputHistory& history;
    std::atomic<bool> done{};
    ULONGLONG drainedAfter{};
    std::thread pump;

    static LRESULT CALLBACK mouse(int code, WPARAM w, LPARAM l) {
        if (code == HC_ACTION) events->mouse(UINT(w), *reinterpret_cast<MSLLHOOKSTRUCT*>(l));
        return CallNextHookEx(nullptr, code, w, l);
    }
    static LRESULT CALLBACK keyboard(int code, WPARAM w, LPARAM l) {
        if (code == HC_ACTION) events->keyboard(*reinterpret_cast<KBDLLHOOKSTRUCT*>(l));
        return CallNextHookEx(nullptr, code, w, l);
    }
    static LRESULT CALLBACK receive(HWND window, UINT message, WPARAM w, LPARAM l) {
        if (message == WM_INPUT) events->raw(reinterpret_cast<HRAWINPUT>(l));
        if (message == WM_DISPLAYCHANGE || message == WM_WTSSESSION_CHANGE) events->failed = true;
        return DefWindowProcW(window, message, w, l);
    }
    void run() {
        events = &state;
        auto module = GetModuleHandleW(nullptr);
        WNDCLASSW cls{};
        cls.lpfnWndProc = receive;
        cls.hInstance = module;
        cls.lpszClassName = L"ThreadlinesInputMonitor";
        RegisterClassW(&cls);
        HWND window = CreateWindowExW(0, cls.lpszClassName, nullptr, WS_POPUP, 0, 0, 0, 0,
                                      nullptr, nullptr, module, nullptr);
        RAWINPUTDEVICE devices[]{{1, 2, RIDEV_INPUTSINK, window}, {1, 6, RIDEV_INPUTSINK, window}};
        auto m = SetWindowsHookExW(WH_MOUSE_LL, mouse, module, 0);
        auto k = SetWindowsHookExW(WH_KEYBOARD_LL, keyboard, module, 0);
        if (!window || !m || !k || !RegisterRawInputDevices(devices, 2, sizeof(devices[0]))) {
            state.failed = true;
        } else {
            state.anchored = GetCursorPos(&state.anchor) != FALSE;
            state.last = std::max(state.last.load(),history.read());
            while (!done && !state.failed) {
                MSG msg;
                while (!done && PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE))
                    DispatchMessageW(&msg);
                state.beat = GetTickCount64();
                if (MsgWaitForMultipleObjectsEx(0, nullptr, 10, QS_ALLINPUT, MWMO_INPUTAVAILABLE)
                    == WAIT_FAILED) state.failed = true;
            }
            // Drain queued hooks and raw input after the last injection tick.
            // If the pump is overloaded, do not grant a synthetic exemption.
            auto before = GetTickCount64();
            MSG pending;
            for (int i = 0; i < 256 && !state.failed; ++i) {
                if (!PeekMessageW(&pending,nullptr,0,0,PM_REMOVE)) {
                    drainedAfter = before;
                    break;
                }
                DispatchMessageW(&pending);
            }
            for (auto& device : devices) {
                device.dwFlags = RIDEV_REMOVE;
                device.hwndTarget = nullptr;
            }
            RegisterRawInputDevices(devices, 2, sizeof(devices[0]));
        }
        if (m) UnhookWindowsHookEx(m);
        if (k) UnhookWindowsHookEx(k);
        if (window) DestroyWindow(window);
    }
public:
    InputMonitor(Activity& activity, InputHistory& recent)
        : state(activity), history(recent), pump([this]{ run(); }) {}
    ~InputMonitor() {
        // Keep listening past the injected tick. A later physical event with
        // the same coarse timestamp must still be observed by this pump.
        auto tick = state.synthetic.load();
        if (tick && tick >= GetTickCount64()) Sleep(25);
        done = true;
        pump.join();
        history.human = state.last;
        history.synthetic = !state.taken && !state.failed && tick == state.synthetic &&
                            tick > history.human && tick < drainedAfter ? tick : 0;
    }
    template<class F> void waitForPause(F check) {
        wait(state,check, [&]{ return history.read(); }, []{ return anyKeyDown(); });
    }
    template<class F, class Read, class Held>
    static void wait(Activity& state, F check, Read read, Held held) {
        auto start = GetTickCount64();
        ULONGLONG ready{};
        for (;;) {
            check();
            auto now = GetTickCount64();
            if (state.failed || (now > start + 250 && !state.healthy(now))) throw monitorLost;
            if (now >= start + 4000)
                throw Failure{L"USER_ACTIVE_BUSY", L"Wait for the user to finish."};
            if (!ready && state.healthy(now)) ready = now;
            if (ready && now >= ready + 30 && state.healthy(now) &&
                now >= std::max(state.last.load(),read()) + 1500 && !held()) {
                state.armed = true;
                if (GetTickCount64() < std::max(state.last.load(),read()) + 1500 || held() || state.taken) {
                    state.taken = true;
                    throw takeover;
                }
                return;
            }
            Sleep(10);
        }
    }
};
} // namespace tl
