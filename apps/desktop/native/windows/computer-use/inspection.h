#pragma once
#include "ocr.h"
#include "foregroundTarget.h"

namespace tl {
struct Target {
    HWND hwnd;
    Identity app;
    Text cls;
    History history;

    void validate(HWND live, Identity const& identity, Text const& currentClass) const {
        if (hwnd != live || app != identity || cls != currentClass) stale();
    }
};
inline BOOL CALLBACK collectWindows(HWND hwnd, LPARAM arg) {
    auto& windows = *reinterpret_cast<std::vector<HWND>*>(arg);
    if (IsWindowVisible(hwnd)) windows.push_back(hwnd);
    return windows.size() < 4096;
}
inline std::vector<HWND> visibleWindows() {
    std::vector<HWND> windows;
    windows.reserve(4096);
    EnumWindows(collectWindows, reinterpret_cast<LPARAM>(&windows));
    return windows;
}

inline Object windowInfo(Target const& t, uint32_t id) {
    wchar_t title[512]{};
    GetWindowTextW(t.hwnd, title, 512);
    Object info;
    put(info, L"title", title);
    put(info, L"bundleId", t.app.bundleId);
    put(info, L"appName", t.app.appName);
    put(info, L"publisher", t.app.publisher);
    put(info, L"blockId", t.app.blockId);
    number(info, L"pid", t.app.pid);
    number(info, L"windowId", id);
    return info;
}

class Inspection {
    DWORD owner;
    bool interact, managed, foregroundEnabled;
    std::optional<ForegroundTarget> active;
    Text session = uuid();
    std::map<uint32_t, Target> targets;

    Identity resolve(DWORD pid) const {
        return identify(pid, owner, processParents(), session);
    }
    void revalidate(Target const& t) const {
        checkWindow(t.hwnd, t.app.pid);
        t.validate(t.hwnd, resolve(t.app.pid), windowClass(t.hwnd));
        checkWindow(t.hwnd, t.app.pid);
    }
    Object apps() {
        auto parents = processParents();
        std::map<DWORD, uint32_t> counts;
        for (auto hwnd : visibleWindows()) {
            try {
                auto pid = windowPid(hwnd);
                checkWindow(hwnd, pid);
                ++counts[pid];
            } catch (Failure const&) {}
        }
        Array apps;
        for (auto [pid, count] : counts) {
            try {
                auto app = identify(pid, owner, parents, session);
                Object row;
                put(row, L"appName", app.appName);
                put(row, L"publisher", app.publisher);
                put(row, L"bundleId", app.bundleId);
                put(row, L"blockId", app.blockId);
                number(row, L"pid", pid);
                number(row, L"windowCount", count);
                flag(row, L"approved", false);
                flag(row, L"running", true);
                apps.Append(row);
            } catch (Failure const&) {
                // Skip inaccessible, protected and closed processes without leaking details.
            } catch (hresult_error const&) {}
        }
        Object result;
        result.SetNamedValue(L"apps", apps);
        return result;
    }

    Object windows(Object const& p) {
        auto app = resolve(integer(p, L"pid"));
        if (p.GetNamedString(L"bundleId") != app.bundleId) stale();
        Array entries;
        for (auto hwnd : visibleWindows()) {
            if (entries.Size() >= 100) break;
            try {
                if (windowPid(hwnd) != app.pid) continue;
                checkWindow(hwnd, app.pid);
                auto cls = windowClass(hwnd);
                wchar_t title[512]{};
                GetWindowTextW(hwnd, title, 512);
                auto bounds = boundsOf(hwnd);
                checkWindow(hwnd, app.pid);
                auto it = std::find_if(targets.begin(), targets.end(), [&](auto const& pair) {
                    auto const& t = pair.second;
                    return t.hwnd == hwnd && t.app == app && t.cls == cls;
                });
                if (it == targets.end()) {
                    if (targets.size() >= 512) targets.erase(targets.begin());
                    uint32_t id{};
                    do { id = CryptographicBuffer::GenerateRandomNumber() & 0x7fffffff; }
                    while (!id || targets.contains(id));
                    it = targets.emplace(id, Target{hwnd, app, cls, {}}).first;
                }
                Object row;
                number(row, L"windowId", it->first);
                put(row, L"title", title);
                flag(row, L"isOnScreen", !IsIconic(hwnd));
                row.SetNamedValue(L"bounds", bounds.logical());
                entries.Append(row);
            } catch (Failure const&) {}
        }
        if (resolve(app.pid) != app) stale();
        Object result;
        result.SetNamedValue(L"windows", entries);
        put(result, L"appName", app.appName);
        put(result, L"publisher", app.publisher);
        put(result, L"blockId", app.blockId);
        return result;
    }

public:
    explicit Inspection(DWORD pid, bool enabled = false, bool dynamic = false, bool fg = false)
        : owner(pid), interact(enabled), managed(dynamic || enabled), foregroundEnabled(fg) {}
    Object run(Request const& request) {
        auto const& method = request.method;
        auto const& p = request.params;
        if (method == L"_verify" && active && interact && foregroundEnabled) {
            active->verify(p);
            return Object{};
        }
        active.reset();
        if (method == L"_finish") return Object{};
        if (managed && method == L"set_interaction") {
            interact = p.GetNamedBoolean(L"enabled");
            return Object{};
        }
        if (!readMethod(method) && !(interact && (mutation(method) || (foregroundEnabled && foregroundMethod(method))))) throw unsupported;
        if (method == L"probe") {
            Object result;
            bool capture = false;
            try { capture = GraphicsCaptureSession::IsSupported(); } catch (hresult_error const&) {}
            bool canInspect = true;
            try { checkIntegrity(GetCurrentProcess()); } catch (Failure const&) { canInspect = false; }
            flag(result, L"canInspect", canInspect);
            flag(result, L"ocrReady", bool(tryOcrEngine()));
            put(result, L"accessibility", automation() ? L"ready" : L"unavailable");
            put(result, L"screenRecording", capture ? L"ready" : L"unavailable");
            flag(result, L"readOnly", !interact);
            number(result, L"protocolVersion", 4);
            flag(result, L"canForeground", canInspect);
            flag(result, L"foregroundEnabled", foregroundEnabled && interact);
            flag(result, L"canInteract", canInspect && interact);
            return result;
        }
        bool ocr = p.GetNamedBoolean(L"ocr", false) || p.GetNamedBoolean(L"includeOcr", false);
        if (ocr && method != L"snapshot") throw unsupported;
        // An asInvoker manifest also inherits an administrator's elevated token.
        if (method == L"apps" || method == L"app_windows") {
            checkIntegrity(GetCurrentProcess());
            return method == L"apps" ? apps() : windows(p);
        }
        auto id = integer(p, L"windowId");
        auto it = targets.find(id);
        if (it == targets.end()) stale();
        checkIntegrity(GetCurrentProcess());
        auto& t = it->second;
        if (t.app.pid != integer(p, L"pid") || p.GetNamedString(L"bundleId") != t.app.bundleId)
            stale();
        revalidate(t);
        if (foregroundMethod(method)) {
            auto result = active.emplace().prepare(t.hwnd, t.app, t.history, request, owner);
            revalidate(t);
            return result;
        }
        if (mutation(method))
            return performAction(t.hwnd, t.app.pid, t.history, request, [&]{ revalidate(t); });
        if (method == L"window_info") {
            auto info = windowInfo(t, id);
            revalidate(t);
            return info;
        }
        markTarget(t.hwnd);
        auto bounds = boundsOf(t.hwnd);
        Object result;
        History pending;
        if (method == L"snapshot") {
            result = TreeReader(p, bounds, t.app.pid).read(t.hwnd, id, pending);
            if (ocr) result.SetNamedValue(L"ocrItems", readOcr(t.hwnd, pending.snapshots.back()));
        } else {
            try { result = screenshot(t.hwnd, bounds, p); }
            catch (hresult_error const&) { unavailable(); }
            checkCapture(t.hwnd);
            if (foregroundEnabled) {
                t.history.frame = Frame{uuid(), bounds, cropFor(bounds, p),
                                        integer(result, L"width"), integer(result, L"height")};
                put(result, L"frameId", t.history.frame->id);
            }
        }
        revalidate(t);
        if (boundsOf(t.hwnd) != bounds) stale();
        if (!pending.snapshots.empty()) t.history.retain(std::move(pending.snapshots.back()));
        return result;
    }
};

inline Object respond(Inspection& inspector, std::string const& line) {
    hstring id;
    try {
        auto r = parse(line, id);
        return success(id, inspector.run(r));
    } catch (Failure const& e) { return error(id, e); }
    catch (hresult_error const& e) {
        if (e.code() == E_ACCESSDENIED)
            return error(id, {L"TARGET_ELEVATED", L"Windows denied access to the window."});
        return error(id, {L"INVALID_REQUEST", L"Could not read the target or request."});
    } catch (...) { return error(id, {L"INTERNAL_ERROR", L"Window inspection failed."}); }
}
} // namespace tl
