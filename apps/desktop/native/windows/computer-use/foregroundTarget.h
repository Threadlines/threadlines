#pragma once
#include <numeric>
#include "actions.h"
#include "input.h"

namespace tl {
// The public protocol uses logical window coordinates. With frameId the
// coordinates are pixels in that particular cropped, encoded screenshot.
inline POINT framePoint(Frame const& frame, Object const& p) {
    auto x = p.GetNamedNumber(L"x"), y = p.GetNamedNumber(L"y");
    if (!(x >= 0 && x < frame.width && y >= 0 && y < frame.height)) invalid();
    return {frame.bounds.x + frame.crop.x + LONG((floor(x) + .5) * frame.crop.width / frame.width),
            frame.bounds.y + frame.crop.y + LONG((floor(y) + .5) * frame.crop.height / frame.height)};
}
inline void coordinates(Object const& o, POINT point) {
    number(o, L"x", point.x);
    number(o, L"y", point.y);
}
inline POINT readCoordinates(Object const& o) {
    return {LONG(o.GetNamedNumber(L"x")), LONG(o.GetNamedNumber(L"y"))};
}
inline const Failure lostFocus{L"FOREGROUND_DENIED", L"Windows did not keep the requested target in focus."};
inline const Failure covered{L"WINDOW_OCCLUDED", L"The target is covered or capturing input elsewhere."};

enum class Selection { caret, partial, full };
inline const Failure selectionPending{L"SELECTION_PENDING", L"Waiting for the field to select all text."};

inline Selection editSelection(DWORD_PTR range, UINT length) {
    auto start = LOWORD(range), end = HIWORD(range);
    if (start > end || end > length) throw unsupported;
    if (start == end) return Selection::caret;
    return !start && end == length ? Selection::full : Selection::partial;
}

// Compare range endpoints, not text. Repeated substrings must never count
// as the whole document. Require exactly one range in this control.
inline Selection textSelection(IUIAutomationTextPattern* text) {
    com_ptr<IUIAutomationTextRangeArray> ranges;
    com_ptr<IUIAutomationTextRange> selection, document;
    int count{};
    if (!text || FAILED(text->GetSelection(ranges.put())) || !ranges ||
        FAILED(ranges->get_Length(&count)) || count != 1 ||
        FAILED(ranges->GetElement(0, selection.put())) || !selection ||
        FAILED(text->get_DocumentRange(document.put())) || !document) throw unsupported;
    constexpr auto start = TextPatternRangeEndpoint_Start, end = TextPatternRangeEndpoint_End;
    int first{}, last{}, span{}, extent{};
    if (FAILED(selection->CompareEndpoints(start, document.get(), start, &first)) ||
        FAILED(selection->CompareEndpoints(end, document.get(), end, &last)) ||
        FAILED(selection->CompareEndpoints(start, selection.get(), end, &span)) ||
        FAILED(document->CompareEndpoints(start, document.get(), end, &extent)) ||
        first < 0 || last > 0 || span > 0 || extent >= 0) throw unsupported;
    if (!span) return Selection::caret;
    return !first && !last ? Selection::full : Selection::partial;
}

inline Selection currentSelection(IUIAutomationElement* element, HWND focus, UINT length) {
    DWORD_PTR range{};
    UIA_HWND native{};
    if (SUCCEEDED(element->get_CurrentNativeWindowHandle(&native)) &&
        reinterpret_cast<HWND>(native) == focus && lower(windowClass(focus)) == L"edit" &&
        SendMessageTimeoutW(focus, EM_GETSEL, 0, 0, SMTO_ABORTIFHUNG | SMTO_ERRORONEXIT, 100, &range))
        return editSelection(range, length);
    auto text = pattern<IUIAutomationTextPattern>(element, UIA_TextPatternId);
    return textSelection(text.get());
}

inline void verifySelection(Selection selection, bool clear, bool selected) {
    if (selected && selection != Selection::full) throw selectionPending;
    if (!clear && selection != Selection::caret)
        throw Failure{L"UNSUPPORTED_ACTION", L"The field already has selected text. Pass clear=true to replace it."};
}

// Check every ancestor, including non-control nodes in an embedded document.
struct HitPath {
    std::set<RuntimeId> seen;
    bool disabled = false;

    void visit(Node const& n) {
        if (!n.valid || n.hidden || seen.size() >= 97 || n.key.runtime.empty() ||
            !seen.insert(n.key.runtime).second) blocked();
        if (!n.enabled) disabled = true;
    }
    void complete() const {
        if (disabled) throw Failure{L"TARGET_DISABLED", L"The control is disabled."};
    }
};

// Lives only in the MTA worker. No caller-supplied HWND ever reaches the
// input broker. The broker consumes the private reply and never forwards it.
struct ForegroundTarget {
    HWND hwnd{}, popup{};
    bool menuKey{}, menuEnter{};
    DWORD pid{};
    Bounds bounds{};
    bool keyboard{}, typing{}, clear{};
    std::optional<Ref> saved;
    std::unique_ptr<WindowTree> tree;
    Path path;
    std::optional<EmbeddedWebView> embedded;

    void selectRoot(HWND w, Object const& result) {
        if (!isOwnedPopup(hwnd, pid, w)) expired();
        popup = w;
        embedded.reset();
        tree = std::make_unique<WindowTree>(popup, pid, Limits(Object{}), hwnd);
        put(result, L"popup", std::to_wstring(reinterpret_cast<UINT_PTR>(w)));
    }
    void pointRoot(Object const& result, std::vector<PopupFrame> const& popups) {
        for (auto const& frame : popups) {
            auto& b = frame.bounds;
            RECT rect{b.x, b.y, b.x+b.width, b.y+b.height};
            if (PtInRect(&rect, readCoordinates(result))) {
                selectRoot(frame.window, result);
                tree->useRawHitCache();
                return;
            }
        }
    }

    Object prepare(HWND window, Identity const& app, History& history, Request const& r, DWORD owner) {
        hwnd = window;
        pid = app.pid;
        Object result;
        put(result, L"hwnd", std::to_wstring(reinterpret_cast<UINT_PTR>(hwnd)));
        put(result, L"started", std::to_wstring(app.started));
        if (r.method == L"foreground_app") return result;
        if (IsIconic(hwnd)) throw lostFocus;
        bounds = boundsOf(hwnd);
        number(result, L"left", bounds.x);
        number(result, L"top", bounds.y);
        number(result, L"width", bounds.width);
        number(result, L"height", bounds.height);
        number(result, L"dpi", bounds.dpi);
        auto& p = r.params;
        typing = r.method == L"foreground_type";
        keyboard = typing || r.method == L"foreground_press";
        clear = option(p, L"clear");
        if (!keyboard && (!p.HasKey(L"ref") || Text(p.GetNamedString(L"ref")).starts_with(L"t")))
            embedded.emplace(owner, pid, app.started);
        tree = std::make_unique<WindowTree>(hwnd, pid, Limits(Object{}));
        if (embedded) tree->useRawHitCache();
        auto popups = popupFrames(hwnd, pid);
        if (p.HasKey(L"frameId")) {
            if (p.HasKey(L"snapshotId") || p.HasKey(L"ref") || !history.frame ||
                history.frame->id != p.GetNamedString(L"frameId") || history.frame->bounds != bounds || history.frame->popups != popups) expired();
        } else {
            auto id = p.GetNamedString(L"snapshotId");
            bool found = false;
            for (auto const& s : history.snapshots) {
                if (s.id != id || s.bounds != bounds || s.popups != popups) continue;
                if (!s.pointsValid && !p.HasKey(L"ref")) expired();
                found = true;
                break;
            }
            if (!found) expired();
        }
        auto point = [&](const wchar_t* key) {
            auto value = p.GetNamedObject(key);
            return p.HasKey(L"frameId") ? framePoint(*history.frame, value) : logicalPoint(bounds, value);
        };
        if (p.HasKey(L"ref")) {
            if (p.HasKey(L"point") || r.method == L"foreground_drag") invalid();
            auto ref = Text(p.GetNamedString(L"ref"));
            if (ref.starts_with(L"t")) {
                if (r.method != L"foreground_click" && r.method != L"foreground_scroll") throw unsupported;
                // Unlike a UIA ref, a pixel location cannot be resolved against a new tree.
                auto const& latest = history.snapshots.back();
                auto it = latest.ocrRefs.find(ref);
                if (latest.id != p.GetNamedString(L"snapshotId") || it == latest.ocrRefs.end()) expired();
                auto box = it->second;
                coordinates(result, {bounds.x + std::midpoint(box.left, box.right),
                                     bounds.y + std::midpoint(box.top, box.bottom)});
                pointRoot(result, popups);
                history.invalidate();
                return result;
            }
            saved = lookup(history, p);
            if (saved->popup) selectRoot(saved->popup, result);
            path = tree->resolve(*saved);
            refreshPath(*tree, path);
            checkLive(path.back());
            if (typing && (!saved->writable || saved->key.type != UIA_EditControlTypeId)) throw unsupported;
            if (typing) flag(result, L"selectAll", clear && !saved->original.empty);
            if (keyboard) {
                GUITHREADINFO gui{sizeof(gui)};
                if (!GetGUIThreadInfo(GetWindowThreadProcessId(hwnd, nullptr), &gui)) throw lostFocus;
                if (gui.hwndMenuOwner) {
                    if (typing || gui.hwndMenuOwner != hwnd || !popup || windowClass(popup) != L"#32768")
                        throw lostFocus;
                    auto vk = shortcut(Text(p.GetNamedString(L"key"))).front().ki.wVk;
                    if (vk != VK_ESCAPE && vk != VK_RETURN && (vk < VK_LEFT || vk > VK_DOWN)) throw unsupported;
                    menuKey = true;
                    menuEnter = vk == VK_RETURN;
                    flag(result, L"menuKey", true);
                } else if (popup) throw lostFocus;
                RECT box{};
                if (SUCCEEDED(path.back().element->get_CurrentBoundingRectangle(&box)) && !IsRectEmpty(&box))
                    coordinates(result, {std::midpoint(box.left, box.right), std::midpoint(box.top, box.bottom)});
            } else {
                RECT box{};
                check_hresult(path.back().element->get_CurrentBoundingRectangle(&box));
                if (IsRectEmpty(&box)) expired();
                coordinates(result, {std::midpoint(box.left, box.right), std::midpoint(box.top, box.bottom)});
            }
        } else if (keyboard) invalid();
        else if (r.method == L"foreground_drag") {
            coordinates(result, point(L"from"));
            Object end;
            coordinates(end, point(L"to"));
            result.SetNamedValue(L"end", end);
        } else {
            coordinates(result, point(L"point"));
            pointRoot(result, popups);
        }
        history.invalidate();
        return result;
    }

    void verifyEdit(Node const& n, Object const& p, HWND focus) {
        auto value = requiredPattern<IUIAutomationValuePattern>(n, UIA_ValuePatternId);
        BOOL locked{};
        if (FAILED(value->get_CurrentIsReadOnly(&locked)) || locked) blocked();
        if (!option(p, L"initial")) return;
        BString before;
        if (FAILED(readValue(n.element.get(), value.get(), before)) ||
            fieldValue(before).hash != saved->original.hash) expired();
        if (!before.size()) return;
        verifySelection(currentSelection(n.element.get(), focus, before.size()), clear, option(p, L"selected"));
    }
    void verify(Object const& p) {
        if (!tree || boundsOf(hwnd) != bounds) expired();
        tree->checkRoot();
        auto client = automation();
        Element hit;
        if (menuKey) {
            refreshPath(*tree, path);
            // Menu loops often leave keyboard focus on the previous control.
            // Check that control separately, including its raw UIA ancestors.
            auto focus = reinterpret_cast<HWND>(UINT_PTR(std::stoull(Text(p.GetNamedString(L"focus")))));
            if (focus) {
                auto root = GetAncestor(focus, GA_ROOT);
                if (root != hwnd && root != popup) blocked();
                check_hresult(client->ElementFromHandle(focus, hit.put()));
                WindowTree focused(root, pid, Limits(Object{}), hwnd);
                focused.useRawHitCache();
                verifyHit(focused, root, hit, nullptr);
            }
            // Enter invokes the highlighted item. Require the same live focused
            // ref as a normal key press, even when the menu owns the input loop.
            if (!menuEnter) return;
            if (path.back().key.type != UIA_MenuItemControlTypeId) throw lostFocus;
            hit = nullptr;
        }
        if (keyboard) check_hresult(client->GetFocusedElement(hit.put()));
        else check_hresult(client->ElementFromPoint(readCoordinates(p), hit.put()));
        if (!hit) blocked();
        if (saved) {
            refreshPath(*tree, path);
            auto& n = path.back();
            checkLive(n);
            BOOL equal{};
            if (FAILED(client->CompareElements(n.element.get(), hit.get(), &equal)) || !equal) {
                if (typing) throw Failure{L"FOREGROUND_DENIED", L"The field is not focused. Click the field first before foreground typing."};
                throw lostFocus;
            }
            if (typing) verifyEdit(n, p, reinterpret_cast<HWND>(UINT_PTR(std::stoull(
                Text(p.GetNamedString(L"focus"))))));
        }
        verifyHit(*tree, popup ? popup : hwnd, hit, embedded ? &*embedded : nullptr);
    }
    static void verifyHit(WindowTree& view, HWND window, Element hit, EmbeddedWebView* web) {
        auto client = automation();
        // Coordinate clicks must also reject password controls and their children.
        Element root;
        check_hresult(client->ElementFromHandle(window, root.put()));
        com_ptr<IUIAutomationTreeWalker> raw;
        check_hresult(client->get_RawViewWalker(raw.put()));
        HitPath ancestors;
        while (hit) {
            auto n = view.refresh(hit, L"root", web);
            ancestors.visit(n);
            BOOL equal{};
            check_hresult(client->CompareElements(root.get(), hit.get(), &equal));
            if (equal) return ancestors.complete();
            Element parent;
            check_hresult(raw->GetParentElement(hit.get(), parent.put()));
            hit = std::move(parent);
        }
        blocked();
    }
};
} // namespace tl
