#pragma once
#include "identity.h"
#include <uiautomation.h>

namespace tl {
struct Limits {
    uint32_t nodes, depth;
    explicit Limits(Object const& p)
        : nodes(std::clamp(integer(p, L"maxNodes", 350), 1u, 800u)),
          depth(std::clamp(integer(p, L"maxDepth", 14), 1u, 24u)) {}
};

inline bool sensitive(bool passwordKnown, bool password, Text const& automationId) {
    if (!passwordKnown || password) return true;
    auto id = lower(automationId);
    for (auto pattern : {L"password", L"passcode", L"credential", L"secret", L"pinentry",
                         L"pinbox", L"one-time-code", L"securitycode", L"creditcard", L"cvv"})
        if (id.find(pattern) != Text::npos) return true;
    return false;
}
inline Text boundedText(BSTR s, size_t limit) {
    if (!s) return {};
    auto n = std::min<size_t>(SysStringLen(s), limit);
    if (n && IS_HIGH_SURROGATE(s[n-1])) --n;
    return Text(s, n);
}

struct Snapshot {
    Text id = uuid();
    std::map<Text, std::vector<int>> refs;
};
struct History {
    std::deque<Snapshot> snapshots;
    void retain(Snapshot s) {
        snapshots.push_back(std::move(s));
        if (snapshots.size() > 3) snapshots.pop_front();
    }
};

inline com_ptr<IUIAutomation> automation() {
    return create_instance<IUIAutomation>(CLSID_CUIAutomation8, CLSCTX_INPROC_SERVER);
}

// Run on the worker's dedicated MTA thread. Cache only the current node. A
// subtree cache could materialize the whole document before enforcing limits.
class TreeReader {
    com_ptr<IUIAutomation> uia = automation();
    com_ptr<IUIAutomationCacheRequest> cache;
    com_ptr<IUIAutomationTreeWalker> walker;
    Limits limits;
    Bounds bounds;
    DWORD pid;
    uint32_t visited = 0;
    bool truncated = false;
    Array nodes;
    Snapshot snapshot;
    Text tree;

    void walk(IUIAutomationElement* e, uint32_t depth) {
        ++visited;
        int process{};
        BOOL password{};
        if (FAILED(e->get_CachedProcessId(&process)) || static_cast<DWORD>(process) != pid) return;
        auto known = SUCCEEDED(e->get_CachedIsPassword(&password));
        BSTR id{};
        e->get_CachedAutomationId(&id);
        bool hidden = sensitive(known, password != FALSE, boundedText(id, 256));
        SysFreeString(id);
        if (hidden) return;

        Object node;
        Text ref = L"e" + std::to_wstring(nodes.Size() + 1);
        put(node, L"ref", ref);
        BSTR role{}, name{};
        e->get_CachedLocalizedControlType(&role);
        e->get_CachedName(&name);
        auto roleText = boundedText(role, 80);
        auto title = boundedText(name, 160);
        put(node, L"role", roleText);
        put(node, L"title", title);
        tree.append(depth * 2, L' ');
        tree += roleText + L" " + Text(JsonValue::CreateStringValue(title).Stringify()) +
                L" [ref=" + ref + L"]\n";
        SysFreeString(role);
        SysFreeString(name);
        BOOL value{};
        if (SUCCEEDED(e->get_CachedIsEnabled(&value))) flag(node, L"enabled", value != FALSE);
        if (SUCCEEDED(e->get_CachedHasKeyboardFocus(&value))) flag(node, L"focused", value != FALSE);
        // Fetch values only after the password and process checks.
        VARIANT text{};
        if (SUCCEEDED(e->GetCurrentPropertyValue(UIA_ValueValuePropertyId, &text)) &&
            text.vt == VT_BSTR) put(node, L"value", boundedText(text.bstrVal, 200));
        VariantClear(&text);
        RECT r{};
        if (SUCCEEDED(e->get_CachedBoundingRectangle(&r)) && r.right > r.left && r.bottom > r.top) {
            auto s = bounds.scale();
            node.SetNamedValue(L"bounds", rect((double(r.left) - bounds.x) / s,
                (double(r.top) - bounds.y) / s, (double(r.right) - r.left) / s,
                (double(r.bottom) - r.top) / s));
        }
        node.SetNamedValue(L"actions", Array{});
        nodes.Append(node);

        // Keep only the UIA runtime identifier, never an actionable COM object.
        SAFEARRAY* ids{};
        if (SUCCEEDED(e->GetRuntimeId(&ids)) && ids) {
            LONG begin{}, end{};
            if (SUCCEEDED(SafeArrayGetLBound(ids, 1, &begin)) &&
                SUCCEEDED(SafeArrayGetUBound(ids, 1, &end)) && end >= begin && double(end)-begin < 64) {
                for (LONG i = begin; ; ++i) {
                    int n{};
                    if (SUCCEEDED(SafeArrayGetElement(ids, &i, &n))) snapshot.refs[ref].push_back(n);
                    if (i == end) break;
                }
            }
            SafeArrayDestroy(ids);
        }
        if (depth >= limits.depth || visited >= limits.nodes) {
            truncated = true;
            return;
        }
        com_ptr<IUIAutomationElement> child;
        walker->GetFirstChildElementBuildCache(e, cache.get(), child.put());
        while (child) {
            walk(child.get(), depth + 1);
            if (visited >= limits.nodes) { truncated = true; break; }
            com_ptr<IUIAutomationElement> next;
            walker->GetNextSiblingElementBuildCache(child.get(), cache.get(), next.put());
            child = std::move(next);
        }
    }

public:
    TreeReader(Object const& p, Bounds b, DWORD target) : limits(p), bounds(b), pid(target) {
        check_hresult(uia->CreateCacheRequest(cache.put()));
        check_hresult(cache->put_TreeScope(TreeScope_Element));
        for (auto key : {UIA_ProcessIdPropertyId, UIA_IsPasswordPropertyId, UIA_AutomationIdPropertyId,
                         UIA_LocalizedControlTypePropertyId, UIA_NamePropertyId, UIA_IsEnabledPropertyId,
                         UIA_HasKeyboardFocusPropertyId, UIA_BoundingRectanglePropertyId})
            check_hresult(cache->AddProperty(key));
        check_hresult(uia->get_ControlViewWalker(walker.put()));
    }
    Object read(HWND hwnd, uint32_t windowId, History& history) {
        com_ptr<IUIAutomationElement> root;
        check_hresult(uia->ElementFromHandleBuildCache(hwnd, cache.get(), root.put()));
        if (!root) stale();
        walk(root.get(), 0);
        Object result;
        number(result, L"windowId", windowId);
        put(result, L"snapshotId", snapshot.id);
        result.SetNamedValue(L"windowBounds", bounds.logical());
        result.SetNamedValue(L"nodes", nodes);
        put(result, L"tree", tree);
        flag(result, L"truncated", truncated);
        history.retain(std::move(snapshot));
        return result;
    }
};
} // namespace tl
