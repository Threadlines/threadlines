#pragma once
#include "foregroundTarget.h"
#include "embeddedWebView.h"

namespace tl {
inline void checkDesktop() {
    auto desktop = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
    if (!desktop) blocked();
    wchar_t name[128]{};
    DWORD bytes{};
    auto valid = GetUserObjectInformationW(desktop, UOI_NAME, name, sizeof(name), &bytes);
    CloseDesktop(desktop);
    if (!valid || _wcsicmp(name, L"Default") != 0) blocked();
}

inline void validateForeground(Request const& r) {
    auto& p = r.params;
    auto& m = r.method;
    if (!foregroundMethod(m) || p.HasKey(L"modifiers") || option(p, L"submit") ||
        (m != L"foreground_type" && p.HasKey(L"clear")) ||
        (m != L"foreground_click" && (p.HasKey(L"button") || p.HasKey(L"doubleClick")))) throw unsupported;
    if (m == L"foreground_type") validateTyping(Text(p.GetNamedString(L"text")));
    if (m == L"foreground_press") shortcut(Text(p.GetNamedString(L"key")));
    if (m == L"foreground_click") {
        auto button = p.GetNamedString(L"button", L"left");
        if (button != L"left" && button != L"right") throw unsupported;
        option(p, L"doubleClick");
    }
    if (m == L"foreground_scroll") {
        auto x = p.HasKey(L"deltaX") ? p.GetNamedNumber(L"deltaX") : 0;
        auto y = p.HasKey(L"deltaY") ? p.GetNamedNumber(L"deltaY") : 0;
        if ((x != 0) == (y != 0) || std::abs(x + y) > 1200 || floor(x+y) != x+y) invalid();
    }
    if (m == L"foreground_app") {
        auto action = p.GetNamedString(L"action");
        if (action != L"focus" && action != L"restore") throw unsupported;
    }
}

inline bool inWindow(Bounds b, POINT p) {
    return int64_t(p.x) - b.x >= 0 && int64_t(p.x) - b.x < b.width &&
           int64_t(p.y) - b.y >= 0 && int64_t(p.y) - b.y < b.height;
}

// Absolute input can round to the adjacent pixel. Never extend the window's
// bounds by that pixel, even at a shared edge between two monitors.
template<class Check, class Read>
POINT waitForCursor(POINT target, Bounds bounds, Check check, Read read) {
    auto deadline = GetTickCount64() + 100;
    for (;;) {
        check();
        POINT cursor{};
        if (!read(&cursor)) throw covered;
        if (std::abs(int64_t(cursor.x) - target.x) <= 1 &&
            std::abs(int64_t(cursor.y) - target.y) <= 1) {
            if (!inWindow(bounds, cursor)) throw covered;
            return cursor;
        }
        if (GetTickCount64() >= deadline) throw covered;
        Sleep(5);
    }
}

// Repeat only the read-only selection check. Never resend Ctrl+A or the text.
template<class Check, class Verify>
void waitForSelection(Check check, Verify verify) {
    auto deadline = GetTickCount64() + 250;
    for (;;) {
        check();
        try {
            verify();
            return;
        } catch (Failure const& failure) {
            if (failure.code != selectionPending.code) throw;
        }
        if (GetTickCount64() >= deadline) expired();
        Sleep(10);
    }
}

struct ForegroundRun {
    DWORD owner;
    InputState& state;
    uint64_t ticket;
    Activity& activity;
    std::function<void(Object const&)> verify;
    HWND hwnd{};
    DWORD pid{};
    handle process;
    Text cls;
    Bounds bounds{};
    bool dragging = false;
    std::function<void(std::optional<POINT>)> indicate;
    std::optional<POINT> keyTarget;
    std::optional<EmbeddedWebView> embedded;

    HWND popup{};
    Bounds popupBounds{};
    bool menuKey{};
    void check() const { state.check(ticket, activity); }
    void pin(DWORD target, Object const& info) {
        pid = target;
        hwnd = reinterpret_cast<HWND>(UINT_PTR(std::stoull(Text(info.GetNamedString(L"hwnd")))));
        process.attach(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid));
        FILETIME birth{}, exit{}, kernel{}, user{};
        if (!process || !GetProcessTimes(process.get(), &birth, &exit, &kernel, &user) ||
            ((uint64_t(birth.dwHighDateTime) << 32) | birth.dwLowDateTime) !=
                std::stoull(Text(info.GetNamedString(L"started")))) stale();
        auto parents = processParents();
        if (isOwnerSubprocess(pid, owner, parents)) blocked();
        embedded.emplace(owner, pid, (uint64_t(birth.dwHighDateTime) << 32) | birth.dwLowDateTime);
        cls = windowClass(hwnd);
        if (info.HasKey(L"popup")) {
            popup = reinterpret_cast<HWND>(UINT_PTR(std::stoull(Text(info.GetNamedString(L"popup")))));
            if (!isOwnedPopup(hwnd, pid, popup)) expired();
            popupBounds = boundsOf(popup);
            menuKey = option(info, L"menuKey");
            embedded.reset();
        }
        if (info.HasKey(L"dpi")) {
            bounds = {int(info.GetNamedNumber(L"left")), int(info.GetNamedNumber(L"top")),
                      int(integer(info, L"width")), int(integer(info, L"height")), integer(info, L"dpi")};
        }
        activity.radius = MulDiv(12, GetDpiForWindow(hwnd), 96);
    }
    // The worker verifies the executable and signature. Keep that exact
    // process open across dispatch so a recycled PID cannot inherit the check.
    void identity() const {
        check();
        checkDesktop();
        if (WaitForSingleObject(process.get(), 0) != WAIT_TIMEOUT || windowClass(hwnd) != cls) stale();
        checkWindow(hwnd, pid);
        checkIntegrity(process.get());
        if (!IsWindowEnabled(hwnd)) throw disabledWindow;
        if (bounds.dpi && boundsOf(hwnd) != bounds) expired();
    }
    void activate(bool restore) {
        identity();
        if (IsIconic(hwnd)) {
            if (!restore) throw lostFocus;
            check();
            state.sent = true;
            if (!ShowWindowAsync(hwnd, SW_RESTORE)) throw lostFocus;
            for (int i = 0; i < 50 && IsIconic(hwnd); ++i) { check(); Sleep(10); }
            if (IsIconic(hwnd)) throw lostFocus;
        }
        if (GetForegroundWindow() != hwnd) {
            identity();
            check();
            SetForegroundWindow(hwnd);
            for (int i = 0; i < 25 && GetForegroundWindow() != hwnd; ++i) { check(); Sleep(10); }
            if (GetForegroundWindow() != hwnd)
                throw Failure{L"FOREGROUND_DENIED", L"Windows kept another window in front. Bring Threadlines or the target app to the front on the Windows PC and try again."};
        }
        guard(nullptr, false);
    }
    bool inside(HWND w, bool allowWebView) {
        if (!w || protectedWindowClass(windowClass(w))) return false;
        auto root = GetAncestor(w, GA_ROOT);
        if (root != hwnd) return root == popup && windowPid(w) == pid && isOwnedPopup(hwnd, pid, root);
        auto candidate = windowPid(w);
        if (candidate == pid) return true;
        return allowWebView && embedded && embedded->allow(candidate) &&
               GetAncestor(w, GA_ROOT) == hwnd && windowPid(w) == candidate;
    }
    HWND guard(POINT const* at, bool keyboard) {
        identity();
        return recipient(at, keyboard);
    }
    HWND recipient(POINT const* at, bool keyboard) {
        if (popup && (!isOwnedPopup(hwnd, pid, popup) || boundsOf(popup) != popupBounds)) expired();
        GUITHREADINFO gui{sizeof(GUITHREADINFO)};
        if (IsIconic(hwnd) || !IsWindowEnabled(hwnd) || GetForegroundWindow() != hwnd ||
            !GetGUIThreadInfo(0, &gui) || gui.hwndActive != hwnd || (gui.hwndMenuOwner && gui.hwndMenuOwner != hwnd) ||
            gui.hwndMoveSize || windowPid(hwnd) != pid) throw lostFocus;
        if (keyboard && menuKey != (gui.hwndMenuOwner == hwnd)) throw lostFocus;
        if (gui.hwndCapture) {
            auto capture = gui.hwndCapture;
            auto root = GetAncestor(capture, GA_ROOT);
            bool owned = isOwnedPopup(hwnd, pid, root);
            bool menu = gui.hwndMenuOwner == hwnd || (owned && lower(windowClass(root)) == L"combolbox") ||
                (popup && lower(windowClass(popup)) == L"combolbox");
            if (menu) {
                if ((!owned && root != hwnd) || windowPid(capture) != pid ||
                    protectedWindowClass(windowClass(capture))) throw covered;
            } else if (!dragging || !inside(capture, true)) throw covered;
        }
        HWND hit{};
        if (at) {
            if (!inWindow(popup ? popupBounds : bounds, *at) || !MonitorFromPoint(*at, MONITOR_DEFAULTTONULL)) throw covered;
            hit = WindowFromPoint(*at);
            // Verifying a new process can take time. Recheck the actual recipient afterwards.
            if (GetAncestor(hit, GA_ROOT) != (popup ? popup : hwnd) || !inside(hit, true) || WindowFromPoint(*at) != hit) throw covered;
            if (GetForegroundWindow() != hwnd || windowPid(hwnd) != pid) throw lostFocus;
        }
        if (keyboard && !(menuKey && !gui.hwndFocus)) {
            if (!inside(gui.hwndFocus, false)) blocked();
            auto name = lower(windowClass(gui.hwndFocus));
            if ((name == L"edit" || name.starts_with(L"richedit")) &&
                (GetWindowLongPtrW(gui.hwndFocus, GWL_STYLE) & ES_PASSWORD)) blocked();
        }
        check();
        return at ? hit : gui.hwndFocus;
    }
    void keys(Batch batch, bool initial = false, bool selected = false) {
        auto focus = guard(nullptr, true);
        Object p;
        put(p, L"focus", std::to_wstring(reinterpret_cast<UINT_PTR>(focus)));
        flag(p, L"initial", initial);
        flag(p, L"selected", selected);
        if (selected) {
            waitForSelection([&] {
                if (guard(nullptr, true) != focus) throw lostFocus;
            }, [&]{ verify(p); });
        } else verify(p);
        if (anyKeyDown()) {
            activity.taken = true;
            throw takeover;
        }
        if (guard(nullptr, true) != focus) throw lostFocus;
        state.send(ticket, std::move(batch));
        if (indicate) indicate(keyTarget);
    }
    POINT pointer(POINT at, Batch batch, bool move = false, bool startDrag = false) {
        auto source = guard(&at, false);
        Object p;
        coordinates(p, at);
        verify(p);
        if (guard(&at, false) != source) throw covered;
        if (startDrag) state.setDragSource(hwnd, windowPid(source), source);
        if (!move) {
            POINT cursor{};
            if (!GetCursorPos(&cursor) || cursor.x != at.x || cursor.y != at.y) throw covered;
        }
        state.send(ticket, std::move(batch));
        if (!move) {
            if (indicate) indicate(at);
            return at;
        }
        auto landed = waitForCursor(at, popup ? popupBounds : bounds, [&]{ check(); }, GetCursorPos);
        guard(&landed, false);
        if (dragging && indicate) indicate(landed);
        return landed;
    }
    void type(Object const& p, bool clear) {
        auto text = p.GetNamedString(L"text");
        if (clear) {
            auto ctrl = keyInput(VK_LCONTROL), a = keyInput('A');
            keys({ctrl, a, releaseInput(a), releaseInput(ctrl)}, true);
        }
        for (unsigned i = 0; i < text.size();) {
            bool first = !i;
            Batch unit;
            auto append = [&] {
                auto key = keyInput(0, text[i++]);
                unit.push_back(key);
                unit.push_back(releaseInput(key));
            };
            auto c = text[i];
            append();
            if (c >= 0xd800 && c <= 0xdbff) append();
            keys(std::move(unit), first, first && clear);
        }
    }
    void run(Request const& r, Object const& info) {
        auto& p = r.params;
        activate(r.method == L"foreground_app" && p.GetNamedString(L"action") == L"restore");
        if (r.method == L"foreground_app") {
            if (indicate) indicate(std::nullopt);
            return;
        }
        if (info.HasKey(L"x")) keyTarget = readCoordinates(info);
        if (r.method == L"foreground_press") return keys(shortcut(Text(p.GetNamedString(L"key"))));
        if (r.method == L"foreground_type") return type(p, info.GetNamedBoolean(L"selectAll"));
        // A UIA control ref belongs to the host process, even for a pointer action.
        if (p.HasKey(L"ref") && !Text(p.GetNamedString(L"ref")).starts_with(L"t")) embedded.reset();
        auto start = readCoordinates(info);
        start = pointer(start, {moveInput(start)}, true);
        if (r.method == L"foreground_scroll") {
            auto x = p.GetNamedNumber(L"deltaX", 0);
            pointer(start, {mouseInput(x ? MOUSEEVENTF_HWHEEL : MOUSEEVENTF_WHEEL,
                                      DWORD(LONG(x ? x : -p.GetNamedNumber(L"deltaY"))))});
        } else if (r.method == L"foreground_click") {
            auto down = mouseInput(p.GetNamedString(L"button", L"left") == L"right" ?
                                   MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_LEFTDOWN);
            pointer(start, {down, releaseInput(down)});
            if (option(p, L"doubleClick")) pointer(start, {down, releaseInput(down)});
        } else {
            auto end = readCoordinates(info.GetNamedObject(L"end"));
            guard(&end, false);
            pointer(start, {mouseInput(MOUSEEVENTF_LEFTDOWN)}, false, true);
            dragging = true;
            POINT landed = start;
            for (int i = 1; i <= 12; ++i) {
                POINT step{start.x + MulDiv(end.x-start.x, i, 12), start.y + MulDiv(end.y-start.y, i, 12)};
                landed = pointer(step, {moveInput(step)}, true);
            }
            pointer(landed, {mouseInput(MOUSEEVENTF_LEFTUP)});
        }
        check();
    }
};
} // namespace tl
