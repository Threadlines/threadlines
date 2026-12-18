#pragma once
#include "popup.h"
#include "pointer.h"
#include <dwmapi.h>
#include <atomic>
#include <mutex>
#include <thread>

namespace tl {
constexpr DWORD overlayStyles = WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST |
                                WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW;

// Keep the center of even a very large window empty. Only the four narrow
// edges and the animated pointer need backing bitmaps.
struct OverlayLayer {
    HWND window{};
    ~OverlayLayer() { if (window) DestroyWindow(window); }
    void hide() { if (window) ShowWindow(window, SW_HIDE); }
    template<class Pixel>
    bool draw(int x, int y, int w, int h, Pixel pixel) {
        if (w <= 0 || h <= 0 || int64_t(w)*h > 2000000) return false;
        if (!window) {
            window = CreateWindowExW(overlayStyles, L"STATIC", L"", WS_POPUP, 0, 0, 0, 0,
                                     nullptr, nullptr, GetModuleHandleW(nullptr), nullptr);
            if (!window || !SetWindowDisplayAffinity(window, WDA_EXCLUDEFROMCAPTURE)) {
                if (window) DestroyWindow(window);
                window = nullptr;
                return false;
            }
        }
        BITMAPINFO info{};
        info.bmiHeader = {sizeof(BITMAPINFOHEADER), w, -h, 1, 32, BI_RGB};
        auto dc = CreateCompatibleDC(nullptr);
        if (!dc) return false;
        void* bits{};
        auto bitmap = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &bits, nullptr, 0);
        bool painted = false;
        if (bitmap) {
            auto previous = SelectObject(dc, bitmap);
            auto out = static_cast<DWORD*>(bits);
            for (int j = 0; j < h; ++j)
                for (int i = 0; i < w; ++i) *out++ = pixel(i,j);
            POINT dest{x,y}, origin{};
            SIZE size{w,h};
            BLENDFUNCTION blend{AC_SRC_OVER, 0, 255, AC_SRC_ALPHA};
            painted = UpdateLayeredWindow(window, nullptr, &dest, &size, dc, &origin,
                                           0, &blend, ULW_ALPHA) != FALSE;
            SelectObject(dc, previous);
            DeleteObject(bitmap);
        }
        DeleteDC(dc);
        if (painted) SetWindowPos(window, HWND_TOPMOST, 0, 0, 0, 0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW);
        return painted;
    }
};

inline DWORD overlayBlue(int a) {
    return (DWORD(a)<<24) | ((a*91/255)<<16) | ((a*140/255)<<8) | a;
}
struct Cue {
    HWND hwnd{};
    DWORD pid{};
    std::optional<POINT> point;
    bool click{}, drag{}, foreground{};
};

inline bool lightAppsTheme() {
    DWORD light{}, size = sizeof(light);
    return RegGetValueW(HKEY_CURRENT_USER,
        L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",L"AppsUseLightTheme",
        RRF_RT_REG_DWORD,nullptr,&light,&size) == ERROR_SUCCESS && light != 0;
}

struct OverlayFrame {
    Cue cue;
    uint64_t ticket{}, start{}, until{}, finishTime{};
    POINT origin{};
    double travel{};

    POINT position(uint64_t now) const {
        auto target = *cue.point;
        if (!travel) return target;
        double t = pointerEase(double(now-start)/travel,.32,.04,.22);
        return {LONG(std::round(std::lerp(double(origin.x),double(target.x),t))),
                LONG(std::round(std::lerp(double(origin.y),double(target.y),t)))};
    }
    OverlayFrame next(Cue nextCue, uint64_t nextTicket, uint64_t now) const {
        OverlayFrame frame{nextCue,nextTicket,now,now+21000};
        if (ticket == nextTicket && cue.hwnd == nextCue.hwnd && cue.pid == nextCue.pid &&
            !cue.foreground && !nextCue.foreground && cue.point && nextCue.point && now < until) {
            frame.origin = position(now);
            auto distance = std::hypot(double(nextCue.point->x)-frame.origin.x,
                                       double(nextCue.point->y)-frame.origin.y);
            if (distance) frame.travel = std::clamp(distance*.9,180.,420.);
        }
        return frame;
    }
    double ping(uint64_t now) const {
        if (!cue.click) return 1;
        auto elapsed = double(now-start)-travel;
        return elapsed < 0 ? 1 : pointerEase(elapsed/620.,0,0,.2);
    }
    double alpha(uint64_t now) const {
        if (cue.foreground && !cue.drag) return ping(now)<1 ? 1 : 0;
        if (!finishTime) return 1;
        if (cue.drag) return 1-pointerEase(double(now-finishTime)/180.,0,0,.2);
        double end = std::max(double(finishTime)+900,double(start)+travel+620);
        return 1-pointerEase((double(now)-end+300)/300,0,0,.2);
    }
    PointerPaint paint(PointerBitmap const* bitmap, bool light, UINT dpi, uint64_t now) const {
        return {cue.foreground ? nullptr : bitmap,pointerBlue(light),dpi/96.,alpha(now),ping(now),cue.drag};
    }
};

struct OverlayPainter {
    OverlayLayer edges[4], cursor;
    RECT previous{};
    UINT previousDpi{};
    void hide() {
        for (auto& edge : edges) edge.hide();
        previousDpi = 0;
        cursor.hide();
    }
    bool border(RECT r, UINT dpi) {
        if (previousDpi == dpi && EqualRect(&previous, &r)) return true;
        int width = r.right-r.left, height = r.bottom-r.top;
        int size = MulDiv(9, dpi, 96);
        if (width <= 2*size || height <= 2*size) return false;
        auto glow = [=](int d) {
            double f = 1.0 - double(d)/size;
            return overlayBlue(d < MulDiv(2, dpi, 96) ? 232 : int(150*f*f));
        };
        if (!edges[0].draw(r.left, r.top, width, size,
                [&](int i,int j){ return glow(std::min({i,width-1-i,j})); }) ||
            !edges[1].draw(r.left, r.bottom-size, width, size,
                [&](int i,int j){ return glow(std::min({i,width-1-i,size-1-j})); }) ||
            !edges[2].draw(r.left, r.top+size, size, height-2*size,
                [&](int i,int){ return glow(i); }) ||
            !edges[3].draw(r.right-size, r.top+size, size, height-2*size,
                [&](int i,int){ return glow(size-1-i); })) return false;
        previous = r;
        previousDpi = dpi;
        return true;
    }
    std::optional<PointerBitmap> arrow;
    UINT arrowDpi{};
    bool light{};
    bool pointer(OverlayFrame const& frame, POINT at, UINT dpi, uint64_t now, bool theme) {
        if (!frame.cue.foreground && (!arrow || arrowDpi != dpi || light != theme)) {
            try { arrow.emplace(dpi,theme); }
            catch (std::bad_alloc const&) { return false; }
            arrowDpi = dpi;
            light = theme;
        }
        auto paint = frame.paint(arrow ? &*arrow : nullptr,theme,dpi,now);
        int radius = MulDiv(36,dpi,96);
        return cursor.draw(at.x-radius,at.y-radius,2*radius,2*radius,[&](int i,int j) {
            return paint.pixel(i-radius,j-radius);
        });
    }
};

// A non-foreground window can also cover the target (for example a pinned
// utility). Do not draw over it. Ignore our transparent layers and windows
// that sit entirely within the empty center of the border.
inline bool edgesVisible(HWND target, RECT frame, int inset) {
    RECT inside = frame;
    InflateRect(&inside,-inset,-inset);
    auto above = target;
    for (int i=0; i<256; ++i) {
        above = GetWindow(above,GW_HWNDPREV);
        if (!above) return true;
        if (!IsWindowVisible(above) || IsIconic(above)) continue;
        DWORD pid{}, cloaked{};
        GetWindowThreadProcessId(above,&pid);
        if (isOwnedPopup(target,pid,above)) continue;
        if (pid == GetCurrentProcessId() && (GetWindowLongW(above,GWL_EXSTYLE)&overlayStyles)==overlayStyles)
            continue;
        RECT box{}, hit{};
        if (!GetWindowRect(above,&box) || !IntersectRect(&hit,&frame,&box)) continue;
        if (hit.left>=inside.left && hit.right<=inside.right && hit.top>=inside.top && hit.bottom<=inside.bottom)
            continue;
        if (SUCCEEDED(DwmGetWindowAttribute(above,DWMWA_CLOAKED,&cloaked,sizeof(cloaked))) && cloaked)
            continue;
        return false;
    }
    return false;
}

class WindowsOverlay {
    std::mutex mutex;
    OverlayFrame pending;
    std::thread thread;
    handle changed{CreateEventW(nullptr,FALSE,FALSE,nullptr)};
    std::atomic<bool> stopping{};
    DWORD owner;
    static inline thread_local WindowsOverlay* current{};
    HWND tracking{};
    static void CALLBACK event(HWINEVENTHOOK, DWORD kind, HWND hwnd, LONG object, LONG, DWORD, DWORD) {
        auto self = current;
        if (!self || !self->tracking) return;
        if (kind != EVENT_SYSTEM_FOREGROUND && hwnd != self->tracking) return;
        if (kind == EVENT_OBJECT_DESTROY && object == OBJID_WINDOW) self->hide();
        SetEvent(self->changed.get());
    }
    void loop() {
        current = this;
        // Brokers are per thread. The desktop chooses the owner, and this
        // mutex also covers the brief overlap while another pump hides.
        auto name = L"Local\\Threadlines.Overlay." + std::to_wstring(owner);
        handle exclusive{CreateMutexW(nullptr,FALSE,name.c_str())};
        if (!exclusive) return;
        auto hook = [](DWORD first, DWORD last) {
            return SetWinEventHook(first,last,nullptr,event,0,0,WINEVENT_OUTOFCONTEXT);
        };
        HWINEVENTHOOK hooks[] = {
            hook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND),
            hook(EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MINIMIZEEND),
            hook(EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_LOCATIONCHANGE),
            hook(EVENT_OBJECT_DESTROY, EVENT_OBJECT_DESTROY)
        };
        OverlayPainter painter;
        bool held = false;
        bool pointerShown = false;
        uint64_t lastPaint{};
        bool theme = false, lastForeground = false, lastDrag = false;
        POINT lastPoint{};
        UINT lastDpi{};
        double lastAlpha{}, lastPing{};
        HANDLE signal = changed.get();
        while (!stopping) {
            MsgWaitForMultipleObjects(1, &signal, FALSE, tracking ? (pointerShown ? 16 : 24) : INFINITE, QS_ALLINPUT);
            MSG message{};
            while (PeekMessageW(&message,nullptr,0,0,PM_REMOVE)) DispatchMessageW(&message);
            OverlayFrame f;
            { std::lock_guard guard(mutex); f = pending; }
            auto now = GetTickCount64();
            auto& cue = f.cue;
            tracking = cue.hwnd;
            DWORD pid{}, cloaked{};
            RECT r{}, cover{}, overlap{};
            auto front = GetForegroundWindow();
            if (stopping || !tracking || f.ticket != epoch || now >= f.until ||
                !GetWindowThreadProcessId(tracking,&pid) || pid != cue.pid) {
                tracking = nullptr;
            } else if (front && IsWindowVisible(tracking) && !IsIconic(tracking) &&
                       SUCCEEDED(DwmGetWindowAttribute(tracking,DWMWA_CLOAKED,&cloaked,sizeof(cloaked))) && !cloaked &&
                       SUCCEEDED(DwmGetWindowAttribute(tracking,DWMWA_EXTENDED_FRAME_BOUNDS,&r,sizeof(r))) &&
                       (front == tracking || isOwnedPopup(tracking,pid,front) || (GetWindowRect(front,&cover) && !IntersectRect(&overlap,&r,&cover)))) {
                if (!held) {
                    auto result = WaitForSingleObject(exclusive.get(),0);
                    held = result == WAIT_OBJECT_0 || result == WAIT_ABANDONED;
                }
                auto dpi = std::clamp(GetDpiForWindow(tracking),96u,480u);
                if (held && edgesVisible(tracking,r,MulDiv(9,dpi,96)) && painter.border(r,dpi)) {
                    if (cue.point && f.alpha(now)>0) {
                        auto at = f.position(now);
                        auto root = GetAncestor(WindowFromPoint(at),GA_ROOT);
                        if (root && (root == tracking || isOwnedPopup(tracking,pid,root))) {
                            if (!pointerShown || lastPaint != f.start) theme = lightAppsTheme();
                            auto alpha = f.alpha(now), ping = f.ping(now);
                            if (pointerShown && lastPaint == f.start && lastDpi == dpi &&
                                lastForeground == cue.foreground && lastDrag == cue.drag &&
                                lastPoint.x == at.x && lastPoint.y == at.y &&
                                lastAlpha == alpha && lastPing == ping) continue;
                            if (painter.pointer(f,at,dpi,now,theme)) {
                                lastForeground = cue.foreground;
                                lastDrag = cue.drag;
                                lastPoint = at;
                                lastDpi = dpi;
                                lastAlpha = alpha;
                                lastPing = ping;
                                lastPaint = f.start;
                                pointerShown = true;
                                continue;
                            }
                        }
                    }
                    if (pointerShown) painter.cursor.hide();
                    pointerShown = false;
                    continue;
                }
            }
            painter.hide();
            pointerShown = false;
            if (held) ReleaseMutex(exclusive.get());
            held = false;
        }
        painter.hide();
        if (held) ReleaseMutex(exclusive.get());
        for (auto h : hooks) if (h) UnhookWinEvent(h);
        current = nullptr;
    }
public:
    std::atomic<uint64_t> epoch{1};
    explicit WindowsOverlay(DWORD ownerPid) : owner(ownerPid) {}
    ~WindowsOverlay() {
        stopping = true;
        hide();
        if (thread.joinable()) thread.join();
    }
    void hide() { ++epoch; SetEvent(changed.get()); }
    void show(uint64_t ticket, Cue cue) noexcept {
        if (!changed || ticket != epoch) return;
        try {
            std::lock_guard guard(mutex);
            if (!thread.joinable()) thread = std::thread([this]{ loop(); });
            auto now = GetTickCount64();
            pending = pending.next(cue,ticket,now);
            SetEvent(changed.get());
        } catch (...) {} // Never fail or replay input because a visual is unavailable.
    }
    void finish(uint64_t ticket) {
        std::lock_guard guard(mutex);
        // A later request can fail before it produces a cue.
        if (pending.ticket != ticket || pending.finishTime) return;
        pending.finishTime = GetTickCount64();
        pending.until = pending.finishTime+300000;
        SetEvent(changed.get());
    }
};
} // namespace tl
