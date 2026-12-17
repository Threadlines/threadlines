#pragma once
#include "popup.h"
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
    bool click{}, drag{};
    int dx{}, dy{};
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
    void pointer(Cue const& cue, POINT at, UINT dpi, double elapsed, std::optional<POINT> trail) {
        int radius = MulDiv(44, dpi, 96);
        double scale = 96.0/dpi;
        bool ok = cursor.draw(at.x-radius, at.y-radius, 2*radius, 2*radius, [&](int i, int j) -> DWORD {
            double x = (i-radius)*scale, y = (j-radius)*scale;
            // White rim and blue arrow, matching the Mac virtual pointer.
            auto arrow = [&](double rim) {
                bool head = x >= -rim && y >= x*.84-1.4*rim &&
                            (y <= 24-.92*x+1.4*rim || y <= 16+rim);
                bool stem = y >= 13 && y <= 30-.44*x+rim &&
                            std::abs(x-.44*y-1) <= 2.6+rim;
                return head || stem;
            };
            if (arrow(0)) return overlayBlue(255);
            if (arrow(1.6)) return 0xffffffff;
            if (cue.dx || cue.dy) {
                double along = x*cue.dx+y*cue.dy-24-5*std::min(1.,elapsed/260.);
                double across = std::abs(x*cue.dy-y*cue.dx);
                if (across <= 8 && std::abs(along+across) < 4)
                    return std::abs(along+across) < 2.5 ? overlayBlue(255) : 0xffffffff;
            }
            if (cue.drag && trail) {
                double u = (trail->x-at.x)*scale, v = (trail->y-at.y)*scale;
                double t = std::clamp((x*u+y*v)/std::max(1.,u*u+v*v),0.,1.);
                if (std::hypot(x-u*t,y-v*t)<3 && x*x+y*y<40*40)
                    return overlayBlue(int(200*(1-t)));
            }
            double phase = std::min(1.,elapsed/480.);
            double distance = std::hypot(x,y);
            if (cue.click && std::abs(distance-6-26*phase)<2) return overlayBlue(int(255*(1-phase)));
            return distance < 10 ? overlayBlue(80) : 0;
        });
        if (!ok) cursor.hide();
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
    struct Frame {
        Cue cue;
        uint64_t ticket{}, start{}, until{};
        std::optional<POINT> trail;
        bool finished = false;
        uint64_t pointerUntil = UINT64_MAX;
    };
    std::mutex mutex;
    Frame pending;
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
        POINT lastPoint{};
        RECT lastFrame{};
        HANDLE signal = changed.get();
        while (!stopping) {
            MsgWaitForMultipleObjects(1, &signal, FALSE, tracking ? 24 : INFINITE, QS_ALLINPUT);
            MSG message{};
            while (PeekMessageW(&message,nullptr,0,0,PM_REMOVE)) DispatchMessageW(&message);
            Frame f;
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
                    auto root = cue.point && now < f.pointerUntil ? GetAncestor(WindowFromPoint(*cue.point),GA_ROOT) : nullptr;
                    if (root && (root == tracking || isOwnedPopup(tracking,pid,root))) {
                        auto elapsed = now-f.start;
                        if (!pointerShown || lastPaint != f.start || !EqualRect(&r,&lastFrame) ||
                            lastPoint.x != cue.point->x || lastPoint.y != cue.point->y ||
                            ((cue.click || cue.dx || cue.dy) && elapsed < 550)) {
                            painter.pointer(cue,*cue.point,dpi,double(elapsed),f.trail);
                            pointerShown = true;
                            lastFrame = r;
                            lastPoint = *cue.point;
                            lastPaint = f.start;
                        }
                    } else {
                        painter.cursor.hide();
                        pointerShown = false;
                    }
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
            // Retain the start even if the pump coalesces every drag step.
            auto trail = cue.drag && !pending.finished && pending.ticket == ticket ?
                (pending.trail ? pending.trail : pending.cue.point) : std::nullopt;
            pending = {cue,ticket,now,now+21000,trail};
            SetEvent(changed.get());
        } catch (...) {} // Never fail or replay input because a visual is unavailable.
    }
    void finish(uint64_t ticket) {
        std::lock_guard guard(mutex);
        // A later action can fail before producing any cue. It must not
        // revive the previous action or reuse its drag origin.
        if (pending.ticket != ticket || pending.finished) return;
        pending.finished = true;
        pending.pointerUntil = GetTickCount64()+650;
        pending.until = GetTickCount64()+300000;
    }
};
} // namespace tl
