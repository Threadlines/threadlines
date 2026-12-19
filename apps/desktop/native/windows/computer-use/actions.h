#pragma once
#include "snapshot.h"
#include <numeric>

namespace tl {
[[noreturn]] inline void expired() {
    throw Failure{L"STALE_SNAPSHOT", L"The control changed. Inspect the window again."};
}
[[noreturn]] inline void foreground() {
    throw Failure{L"NEEDS_FOREGROUND", L"This operation is unavailable in the background."};
}
[[noreturn]] inline void tooLarge() {
    throw Failure{L"VALUE_TOO_LARGE", L"Windows can replace at most 32,768 UTF-16 units."};
}
inline bool option(Object const& p, wchar_t const* name) {
    return p.HasKey(name) && p.GetNamedBoolean(name);
}
inline void validateOptions(hstring const& method, Object const& p) {
    if (!mutation(method) || p.HasKey(L"point") || p.HasKey(L"x") || p.HasKey(L"y") ||
        p.HasKey(L"modifiers") || option(p, L"doubleClick") ||
        (p.HasKey(L"button") && p.GetNamedString(L"button") != L"left") ||
        option(p, L"submit")) throw unsupported;
    if (method == L"type") {
        auto text = p.GetNamedString(L"text");
        if (text.size() > valueLimit) tooLarge();
        if (std::find(text.begin(), text.end(), L'\0') != text.end()) invalid();
    }
}
inline Ref lookup(History const& history, Object const& p) {
    auto id = p.GetNamedString(L"snapshotId");
    auto ref = p.GetNamedString(L"ref");
    for (auto const& snapshot : history.snapshots) {
        if (snapshot.id != id) continue;
        auto it = snapshot.refs.find(Text(ref));
        if (it != snapshot.refs.end()) return it->second;
    }
    expired();
}

// Rewalk upwards from the matched element. Provider changes while we were
// scanning its siblings must not move the action into another window.
inline void refreshPath(WindowTree& tree, Path& path) {
    Element live = path.back().element;
    for (size_t count = path.size(); count; --count) {
        auto& old = path[count - 1];
        auto current = tree.refresh(live, count == 1 ? L"root" : path[count - 2].lineage);
        if (current.hidden) blocked();
        if (!current.valid || current.key != old.key || current.lineage != old.lineage) expired();
        if (!current.enabled) throw Failure{L"TARGET_DISABLED", L"The control is disabled."};
        old = std::move(current);
        if (count > 1) {
            live = tree.parent(live);
            if (!live) expired();
        }
    }
}

template<class T> com_ptr<T> requiredPattern(Node const& node, PATTERNID id) {
    auto p = pattern<T>(node.element.get(), id);
    if (!p) foreground();
    return p;
}

struct Dispatch {
    History& history;
    bool sent = false;
    template<class F> void once(F invoke, Ref const* edited = nullptr) {
        if (edited) history.invalidateEdit(*edited);
        else history.invalidate();
        sent = true;
        if (FAILED(invoke())) throw uncertain;
    }
    void onFailure() {
        if (!sent) return;
        history.invalidate();
        throw uncertain;
    }
};

inline void checkLive(Node const& node) {
    auto e = node.element.get();
    BOOL password{}, enabled{};
    BString id;
    if (FAILED(e->get_CurrentAutomationId(&id.data)) || id.size() > 256) blocked();
    auto known = SUCCEEDED(e->get_CurrentIsPassword(&password));
    if (sensitive(known, password != FALSE, id.text(256))) blocked();
    if (FAILED(e->get_CurrentIsEnabled(&enabled)) || !enabled)
        throw Failure{L"TARGET_DISABLED", L"The control is disabled."};
    if (id.text(256) != node.key.automationId || runtimeId(e) != node.key.runtime) expired();
}

inline void activate(Node const& n, Ref const& ref, Dispatch& dispatch) {
    auto op = activation(n);
    if (op.empty() || ref.activation.empty()) {
        if (ref.writable && !ref.original.empty) throw Failure{L"UNSUPPORTED_ACTION",
            L"This field already contains text. Use computer_type with clear=true only if asked to replace it."};
        if (ref.writable) throw Failure{L"UNSUPPORTED_ACTION",
            L"Use computer_type directly on this field in the background without clicking it first."};
        foreground();
    }
    if (op != ref.activation) expired();
    if (op == L"invoke") {
        auto p = requiredPattern<IUIAutomationInvokePattern>(n, UIA_InvokePatternId);
        checkLive(n);
        dispatch.once([&]{ return p->Invoke(); });
    } else if (op == L"toggle") {
        auto p = requiredPattern<IUIAutomationTogglePattern>(n, UIA_TogglePatternId);
        ToggleState before{}, after{};
        if (FAILED(p->get_CurrentToggleState(&before))) expired();
        checkLive(n);
        dispatch.once([&]{ return p->Toggle(); });
        if (FAILED(p->get_CurrentToggleState(&after)) || before == after) throw uncertain;
    } else if (op == L"select") {
        auto p = requiredPattern<IUIAutomationSelectionItemPattern>(n, UIA_SelectionItemPatternId);
        BOOL selected{};
        if (FAILED(p->get_CurrentIsSelected(&selected))) expired();
        if (selected) return;
        Element group;
        if (FAILED(p->get_CurrentSelectionContainer(group.put())) || !group) foreground();
        auto selection = pattern<IUIAutomationSelectionPattern>(group.get(), UIA_SelectionPatternId);
        BOOL multi{};
        if (!selection || FAILED(selection->get_CurrentCanSelectMultiple(&multi)) || multi) foreground();
        checkLive(n);
        dispatch.once([&]{ return p->Select(); });
        if (FAILED(p->get_CurrentIsSelected(&selected)) || !selected) throw uncertain;
    } else {
        auto p = requiredPattern<IUIAutomationExpandCollapsePattern>(n, UIA_ExpandCollapsePatternId);
        bool expand = op == L"expand";
        checkLive(n);
        dispatch.once([&]{ return expand ? p->Expand() : p->Collapse(); });
        ExpandCollapseState after{};
        if (FAILED(p->get_CurrentExpandCollapseState(&after)) ||
            after != (expand ? ExpandCollapseState_Expanded : ExpandCollapseState_Collapsed))
            throw uncertain;
    }
}

inline void replaceValue(Node const& node, Ref const& ref, Object const& params, Dispatch& dispatch,
                         bool allowForeground = false) {
    if (node.key.type != UIA_EditControlTypeId) foreground();
    auto p = requiredPattern<IUIAutomationValuePattern>(node, UIA_ValuePatternId);
    BOOL locked{};
    if (FAILED(p->get_CurrentIsReadOnly(&locked))) foreground();
    if (locked) throw Failure{L"TARGET_READ_ONLY", L"The field is read-only."};
    if (ref.original.tooLarge) tooLarge();
    if (!ref.writable) expired();
    auto text = params.GetNamedString(L"text");
    bool clear = option(params, L"clear");
    BString replacement;
    replacement.data = SysAllocStringLen(text.c_str(), text.size());
    if (!replacement.data) throw std::bad_alloc();
    checkLive(node);
    // Fetch the digest last to minimize the interval between the draft
    // check and SetValue. UIA provides no atomic compare-and-set.
    BString before;
    auto status = readValue(node.element.get(), p.get(), before);
    if (status == HRESULT_FROM_WIN32(ERROR_FILE_TOO_LARGE)) tooLarge();
    if (FAILED(status)) expired();
    auto current = fieldValue(before);
    if (current.tooLarge) tooLarge();
    if (current.hash != ref.original.hash) expired();
    if (!current.empty && !clear) {
        Text message = L"This field already contains text. Use computer_type with clear=true only if asked to replace it";
        message += allowForeground ? L", or mode=foreground to insert at the caret." : L".";
        throw Failure{L"UNSUPPORTED_ACTION", message};
    }
    if (before.size() == text.size() && before.text(valueLimit) == text) return;
    dispatch.once([&]{ return p->SetValue(replacement.data); }, &ref);
    BString after;
    if (FAILED(readValue(node.element.get(), p.get(), after)) || after.size() > valueLimit ||
        after.size() != text.size() || after.text(valueLimit) != text) throw uncertain;
}

inline ScrollAmount step(double delta, double position) {
    if (!std::isfinite(delta) || std::abs(delta) > 50000) invalid();
    if (delta == 0 || (position == 0 && delta < 0) || (position == 100 && delta > 0))
        return ScrollAmount_NoAmount;
    if (delta > 0) return delta >= 100 ? ScrollAmount_LargeIncrement : ScrollAmount_SmallIncrement;
    return delta <= -100 ? ScrollAmount_LargeDecrement : ScrollAmount_SmallDecrement;
}
inline void scrollControl(Path const& path, Ref const& saved, Object const& params, Dispatch& dispatch) {
    if (saved.scrollTarget.empty()) foreground();
    double dx = params.HasKey(L"deltaX") ? params.GetNamedNumber(L"deltaX") : 0;
    double dy = params.HasKey(L"deltaY") ? params.GetNamedNumber(L"deltaY") : 0;
    if (!dx && !dy) invalid();
    for (auto it = path.rbegin(); it != path.rend(); ++it) {
        if (!(it->key.patterns & Scroll)) continue;
        auto p = requiredPattern<IUIAutomationScrollPattern>(*it, UIA_ScrollPatternId);
        BOOL h{}, v{};
        if (FAILED(p->get_CurrentHorizontallyScrollable(&h)) ||
            FAILED(p->get_CurrentVerticallyScrollable(&v))) foreground();
        if (!h && !v) continue;
        if (saved.scrollTarget != it->lineage) expired();
        if ((dx && !h) || (dy && !v)) foreground();
        double x = -1, y = -1;
        if (h && FAILED(p->get_CurrentHorizontalScrollPercent(&x))) foreground();
        if (v && FAILED(p->get_CurrentVerticalScrollPercent(&y))) foreground();
        auto a = step(dx, x), b = step(dy, y);
        if (a == ScrollAmount_NoAmount && b == ScrollAmount_NoAmount) return;
        checkLive(*it);
        dispatch.once([&]{ return p->Scroll(a, b); });
        double after{};
        auto moved = [&](double before, double delta) {
            return after >= 0 && after <= 100 && (after - before) * delta > 0;
        };
        if (a != ScrollAmount_NoAmount && x >= 0 &&
            (FAILED(p->get_CurrentHorizontalScrollPercent(&after)) || !moved(x, dx))) throw uncertain;
        if (b != ScrollAmount_NoAmount && y >= 0 &&
            (FAILED(p->get_CurrentVerticalScrollPercent(&after)) || !moved(y, dy))) throw uncertain;
        return;
    }
    foreground();
}

// Only the private worker pipe carries native handles. Send the live
// rectangle before a provider call that may block.
inline void (*publishTarget)(HWND, std::optional<POINT>){};
inline void markTarget(HWND hwnd, IUIAutomationElement* element = nullptr) {
    if (!publishTarget) return;
    RECT r{};
    if (element && SUCCEEDED(element->get_CurrentBoundingRectangle(&r)) && !IsRectEmpty(&r))
        publishTarget(hwnd, POINT{std::midpoint(r.left,r.right), std::midpoint(r.top,r.bottom)});
    else publishTarget(hwnd, std::nullopt);
}

inline Object performAction(HWND hwnd, DWORD pid, History& history, Request const& req,
                            std::function<void()> const& revalidate, bool allowForeground = false) {
    validateOptions(req.method, req.params);
    if (Text(req.params.GetNamedString(L"ref", L"")).starts_with(L"t")) {
        if (req.method == L"type") throw unsupported;
        foreground();
    }
    auto saved = lookup(history, req.params);
    WindowTree tree(saved.popup ? saved.popup : hwnd, pid, Limits(Object{}), hwnd);
    Dispatch dispatch{history};
    try {
        auto path = tree.resolve(saved);
        revalidate();
        refreshPath(tree, path);
        auto const& node = path.back();
        if ((req.method == L"click" && !saved.activation.empty()) ||
            (req.method == L"type" && saved.writable && !saved.original.tooLarge &&
             (saved.original.empty || option(req.params, L"clear"))) ||
            (req.method == L"scroll" && !saved.scrollTarget.empty()))
            markTarget(hwnd, node.element.get());
        tree.checkRoot();
        // An invocation can legitimately disable its owner by opening a dialog.
        if (!IsWindowEnabled(hwnd)) throw disabledWindow;
        if (req.method == L"click") activate(node, saved, dispatch);
        else if (req.method == L"type") replaceValue(node, saved, req.params, dispatch, allowForeground);
        else scrollControl(path, saved, req.params, dispatch);
        revalidate();
        Object result;
        put(result, L"mode", L"background_uia");
        flag(result, L"dispatched", dispatch.sent);
        return result;
    } catch (hresult_error const& e) {
        dispatch.onFailure();
        if (e.code() == UIA_E_ELEMENTNOTAVAILABLE) expired();
        throw;
    } catch (...) {
        dispatch.onFailure();
        throw;
    }
}
} // namespace tl
