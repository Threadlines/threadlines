#pragma once
#include "embeddedWebView.h"
#include "popup.h"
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

constexpr size_t valueLimit = 32768;
using RuntimeId = std::vector<int>;
using Element = com_ptr<IUIAutomationElement>;

inline RuntimeId runtimeId(IUIAutomationElement* e) {
    SAFEARRAY* raw{};
    if (FAILED(e->GetRuntimeId(&raw)) || !raw) return {};
    std::unique_ptr<SAFEARRAY, decltype(&SafeArrayDestroy)> ids(raw, SafeArrayDestroy);
    LONG first{}, last{};
    if (SafeArrayGetDim(raw) != 1 || SafeArrayGetElemsize(raw) != sizeof(int) ||
        FAILED(SafeArrayGetLBound(raw, 1, &first)) || FAILED(SafeArrayGetUBound(raw, 1, &last)) ||
        last < first || double(last) - first >= 64) return {};
    RuntimeId result;
    for (LONG i = first; ; ++i) {
        int value{};
        if (FAILED(SafeArrayGetElement(raw, &i, &value))) return {};
        result.push_back(value);
        if (i == last) break;
    }
    return result;
}

template<class T> com_ptr<T> pattern(IUIAutomationElement* e, PATTERNID id) {
    com_ptr<T> p;
    if (FAILED(e->GetCurrentPatternAs(id, __uuidof(T), p.put_void()))) return {};
    return p;
}

struct BString {
    BSTR data{};
    BString() = default;
    BString(BString const&) = delete;
    BString& operator=(BString const&) = delete;
    ~BString() { SysFreeString(data); }
    UINT size() const { return SysStringLen(data); }
    Text text(size_t limit) const { return boundedText(data, limit); }
};

// TextPattern supports bounded reads. Avoid requesting an entire oversized
// document from ValuePattern when the provider exposes both interfaces.
inline HRESULT readValue(IUIAutomationElement* element, IUIAutomationValuePattern* value,
                         BString& result) {
    UIA_HWND native{};
    if (SUCCEEDED(element->get_CurrentNativeWindowHandle(&native)) && native) {
        auto hwnd = reinterpret_cast<HWND>(native);
        if (lower(windowClass(hwnd)) == L"edit") {
            if (GetWindowLongPtrW(hwnd, GWL_STYLE) & ES_PASSWORD) blocked();
            // Some Win32 proxies return only a prefix. Ask for the length
            // without fetching the contents of an oversized native edit.
            DWORD_PTR length{};
            if (!SendMessageTimeoutW(hwnd, WM_GETTEXTLENGTH, 0, 0,
                                     SMTO_ABORTIFHUNG | SMTO_ERRORONEXIT, 200, &length)) return E_FAIL;
            if (length > valueLimit) return HRESULT_FROM_WIN32(ERROR_FILE_TOO_LARGE);
            auto status = value->get_CurrentValue(&result.data);
            if (FAILED(status)) return status;
            return result.size() == length ? S_OK : E_FAIL;
        }
    }
    auto text = pattern<IUIAutomationTextPattern>(element, UIA_TextPatternId);
    if (text) {
        com_ptr<IUIAutomationTextRange> range;
        BString prefix;
        if (SUCCEEDED(text->get_DocumentRange(range.put())) && range &&
            SUCCEEDED(range->GetText(static_cast<int>(valueLimit + 1), &prefix.data)) &&
            prefix.size() > valueLimit) return HRESULT_FROM_WIN32(ERROR_FILE_TOO_LARGE);
    }
    return value->get_CurrentValue(&result.data);
}

struct FieldValue {
    Text hash;
    bool tooLarge = false;
    bool empty = false;
};

// ValuePattern itself has no length parameter. Check the BSTR before copying
// or hashing it. A preview is never used for a write decision.
inline FieldValue fieldValue(BString const& value) {
    if (value.size() > valueLimit) return {{}, true};
    auto bytes = reinterpret_cast<uint8_t const*>(value.data);
    if (!value.size()) return {L"empty", false, true};
    return {digest(CryptographicBuffer::CreateFromByteArray(
        array_view<uint8_t const>(bytes, value.size() * sizeof(wchar_t))))};
}

enum PatternMask : unsigned {
    Invoke = 1, Toggle = 2, Select = 4, Expand = 8, Value = 16, Scroll = 32
};
inline constexpr std::array<PROPERTYID, 6> availability{
    UIA_IsInvokePatternAvailablePropertyId, UIA_IsTogglePatternAvailablePropertyId,
    UIA_IsSelectionItemPatternAvailablePropertyId, UIA_IsExpandCollapsePatternAvailablePropertyId,
    UIA_IsValuePatternAvailablePropertyId, UIA_IsScrollPatternAvailablePropertyId
};
struct NodeKey {
    RuntimeId runtime;
    int type{};
    Text automationId, name;
    unsigned patterns{};
    bool operator==(NodeKey const&) const = default;
};
struct Ref {
    NodeKey key;
    std::vector<Text> ancestors;
    Text activation;
    FieldValue original;
    bool writable = false;
    Text scrollTarget;
    HWND popup{};
};
struct Frame {
    Text id;
    Bounds bounds;
    Crop crop;
    uint32_t width, height;
    std::vector<PopupFrame> popups;
};
struct Snapshot {
    Bounds bounds{};
    Text id = uuid();
    std::map<Text, Ref> refs;
    std::map<Text, RECT> ocrRefs;
    std::vector<PopupFrame> popups;
    bool pointsValid = true;
};
struct History {
    std::deque<Snapshot> snapshots;
    std::optional<Frame> frame;
    void invalidate() { snapshots.clear(); frame.reset(); }
    void invalidateEdit(Ref const& edited) {
        frame.reset();
        for (auto& snapshot : snapshots) {
            snapshot.pointsValid = false;
            snapshot.ocrRefs.clear();
            // Ref numbers are local to each snapshot. Match the edited control
            // across reads even when the tree assigned it a different number.
            std::erase_if(snapshot.refs, [&](auto const& entry) {
                auto const& saved = entry.second;
                return saved.popup == edited.popup && saved.key.runtime == edited.key.runtime;
            });
        }
    }
    void retain(Snapshot s) {
        snapshots.push_back(std::move(s));
        if (snapshots.size() > 3) snapshots.pop_front();
    }
};

inline com_ptr<IUIAutomation> automation() {
    auto client = create_instance<IUIAutomation>(CLSID_CUIAutomation8, CLSCTX_INPROC_SERVER);
    // UIA otherwise moves keyboard focus before Invoke, SetValue and other patterns.
    check_hresult(client.as<IUIAutomation2>()->put_AutoSetFocus(FALSE));
    return client;
}

struct Node {
    Element element;
    NodeKey key;
    bool enabled{}, hidden{}, valid{};
    Text lineage;
};
using Path = std::vector<Node>;

// Both snapshot and action resolution walk only the target's control view.
// Never materialize an unbounded subtree or store COM objects in History.
class WindowTree {
    com_ptr<IUIAutomation> uia = automation();
    com_ptr<IUIAutomationCacheRequest> cache;
    com_ptr<IUIAutomationTreeWalker> walker;
    HWND hwnd, host;
    DWORD pid;
    Limits limits;
    uint32_t visited = 0;

    Node describe(Element const& e, Text const& parent, EmbeddedWebView* embedded = nullptr) const {
        checkRoot();
        auto permitted = [&](DWORD candidate) {
            return candidate == pid || (embedded && embedded->allow(candidate));
        };
        Node n{e};
        auto& k = n.key;
        k.runtime = runtimeId(e.get());
        int process{};
        UIA_HWND native{};
        if (FAILED(e->get_CachedProcessId(&process)) || !permitted(static_cast<DWORD>(process)) ||
            FAILED(e->get_CachedNativeWindowHandle(&native))) return n;
        if (native) {
            auto window = reinterpret_cast<HWND>(native);
            if (GetAncestor(window, GA_ROOT) != hwnd || !permitted(windowPid(window))) return n;
            auto cls = lower(windowClass(window));
            if (protectedWindowClass(cls)) return n;
            // Some Edit proxies omit IsPassword. Exclude the field before reading its name or value.
            if ((GetWindowLongPtrW(window, GWL_STYLE) & ES_PASSWORD) && (cls == L"edit" || cls.starts_with(L"richedit"))) {
                n.hidden = true;
                return n;
            }
        }
        BOOL password{}, enabled{};
        BString id, name;
        auto known = SUCCEEDED(e->get_CachedIsPassword(&password));
        if (FAILED(e->get_CachedAutomationId(&id.data)) || id.size() > 256) return n;
        k.automationId = id.text(256);
        n.hidden = sensitive(known, password != FALSE, k.automationId);
        if (n.hidden || FAILED(e->get_CachedControlType(&k.type))) return n;
        n.enabled = SUCCEEDED(e->get_CachedIsEnabled(&enabled)) && enabled && IsWindowEnabled(host ? host : hwnd);
        if (FAILED(e->get_CachedName(&name.data))) return n;
        k.name = name.text(160);
        for (unsigned i = 0; i < availability.size(); ++i) {
            VARIANT v{};
            if (SUCCEEDED(e->GetCachedPropertyValue(availability[i], &v)) &&
                v.vt == VT_BOOL && v.boolVal) k.patterns |= 1u << i;
            VariantClear(&v);
        }
        n.valid = true;
        if (!k.runtime.empty() && !parent.empty()) {
            Text key = parent + L":" + std::to_wstring(k.type) + L":" +
                       std::to_wstring(k.automationId.size()) + L":" + k.automationId;
            for (int part : k.runtime) key += L":" + std::to_wstring(part);
            n.lineage = hashText(key + L":" + std::to_wstring(k.patterns) + L":" + hashText(k.name));
        }
        return n;
    }

    void walk(Element const& e, Path& path, std::function<void(Path const&)> const& visit) {
        ++visited;
        auto node = describe(e, path.empty() ? L"root" : path.back().lineage);
        // An open Win32 combo popup can point back to its owning window.
        // Never advertise refs along a cyclic path.
        if (!node.key.runtime.empty() && std::any_of(path.begin(), path.end(), [&](Node const& parent) {
                return parent.key.runtime == node.key.runtime;
            })) {
            truncated = true;
            return;
        }
        path.push_back(std::move(node));
        visit(path);
        if (path.back().valid) {
            Element child;
            if (FAILED(walker->GetFirstChildElementBuildCache(e.get(), cache.get(), child.put())))
                truncated = true;
            while (child) {
                if (path.size() > limits.depth || visited >= limits.nodes) {
                    truncated = true;
                    break;
                }
                walk(child, path, visit);
                Element next;
                if (FAILED(walker->GetNextSiblingElementBuildCache(child.get(), cache.get(), next.put())))
                    truncated = true;
                child = std::move(next);
            }
        }
        path.pop_back();
    }
public:
    bool truncated = false;
    uint32_t count() const { return visited; }
    void checkRoot() const {
        if (host && host != hwnd && !isOwnedPopup(host, pid, hwnd)) throw Failure{L"STALE_SNAPSHOT", L"The menu closed. Inspect the window again."};
    }
    WindowTree(HWND window, DWORD process, Limits bounds, HWND approved = nullptr)
        : hwnd(window), host(approved), pid(process), limits(bounds) {
        checkRoot();
        check_hresult(uia->CreateCacheRequest(cache.put()));
        check_hresult(cache->put_TreeScope(TreeScope_Element));
        for (auto key : {UIA_ProcessIdPropertyId, UIA_IsPasswordPropertyId, UIA_AutomationIdPropertyId,
                         UIA_LocalizedControlTypePropertyId, UIA_NamePropertyId, UIA_IsEnabledPropertyId,
                         UIA_HasKeyboardFocusPropertyId, UIA_BoundingRectanglePropertyId,
                         UIA_ControlTypePropertyId, UIA_NativeWindowHandlePropertyId})
            check_hresult(cache->AddProperty(key));
        for (auto key : availability) check_hresult(cache->AddProperty(key));
        check_hresult(uia->get_ControlViewWalker(walker.put()));
    }
    void scan(std::function<void(Path const&)> const& visit) {
        Element root;
        check_hresult(uia->ElementFromHandleBuildCache(hwnd, cache.get(), root.put()));
        if (!root) stale();
        Path path;
        walk(root, path, visit);
    }
    // Follow the saved ancestor chain. Inspect every sibling at each level
    // to detect duplicate matches without scanning unrelated subtrees.
    Path resolve(Ref const& saved) const {
        auto staleRef = Failure{L"STALE_SNAPSHOT", L"The control changed. Inspect the window again."};
        if (saved.ancestors.size() > 24) throw staleRef;
        Element current;
        check_hresult(uia->ElementFromHandleBuildCache(hwnd, cache.get(), current.put()));
        Path path;
        uint32_t examined = 0;
        for (size_t depth = 0; depth <= saved.ancestors.size(); ++depth) {
            bool last = depth == saved.ancestors.size();
            std::optional<Node> match;
            while (current) {
                if (++examined > 800)
                    throw Failure{L"NEEDS_FOREGROUND", L"Too many siblings to verify a unique control."};
                auto n = describe(current, depth ? path.back().lineage : L"root");
                if (last ? n.key.runtime == saved.key.runtime : n.lineage == saved.ancestors[depth]) {
                    if (n.hidden) blocked();
                    if (match || !n.valid || (last && n.key != saved.key)) throw staleRef;
                    match = std::move(n);
                }
                if (!depth) break;
                Element next;
                check_hresult(walker->GetNextSiblingElementBuildCache(current.get(), cache.get(), next.put()));
                current = std::move(next);
            }
            if (!match) throw staleRef;
            path.push_back(std::move(*match));
            if (!last) {
                current = nullptr;
                check_hresult(walker->GetFirstChildElementBuildCache(path.back().element.get(), cache.get(), current.put()));
            }
        }
        return path;
    }
    // Only the foreground hit path traverses raw parents. Preserve the
    // control-view filter for all snapshot and ref lookups.
    void useRawHitCache() {
        com_ptr<IUIAutomationCondition> raw;
        check_hresult(uia->get_RawViewCondition(raw.put()));
        check_hresult(cache->put_TreeFilter(raw.get()));
    }
    Node refresh(Element const& e, Text const& parent, EmbeddedWebView* embedded = nullptr) const {
        Element live;
        check_hresult(e->BuildUpdatedCache(cache.get(), live.put()));
        if (!live) stale();
        return describe(live, parent, embedded);
    }
    Element parent(Element const& e) const {
        Element result;
        check_hresult(walker->GetParentElementBuildCache(e.get(), cache.get(), result.put()));
        return result;
    }
};

inline Text primaryAction(int type, unsigned mask, ExpandCollapseState state) {
    if ((mask & Expand) && (type == UIA_ComboBoxControlTypeId || type == UIA_TreeItemControlTypeId ||
                            type == UIA_MenuItemControlTypeId || type == UIA_SplitButtonControlTypeId)) {
        if (state == ExpandCollapseState_Collapsed) return L"expand";
        if (state == ExpandCollapseState_Expanded) return L"collapse";
        if (state != ExpandCollapseState_LeafNode) return {};
    }
    if ((mask & Select) && (type == UIA_ListItemControlTypeId || type == UIA_TabItemControlTypeId ||
                            type == UIA_RadioButtonControlTypeId || type == UIA_TreeItemControlTypeId))
        return L"select";
    if ((mask & Invoke) && (type == UIA_ButtonControlTypeId || type == UIA_HyperlinkControlTypeId ||
                            type == UIA_MenuItemControlTypeId || type == UIA_SplitButtonControlTypeId))
        return L"invoke";
    return {};
}
inline Text activation(Node const& n) {
    auto mask = n.key.patterns;
    auto type = n.key.type;
    if ((mask & Toggle) && (type == UIA_CheckBoxControlTypeId || type == UIA_ButtonControlTypeId ||
                            type == UIA_MenuItemControlTypeId)) return L"toggle";
    ExpandCollapseState state{};
    if (mask & Expand) {
        auto p = pattern<IUIAutomationExpandCollapsePattern>(n.element.get(), UIA_ExpandCollapsePatternId);
        if (!p || FAILED(p->get_CurrentExpandCollapseState(&state))) return {};
    }
    return primaryAction(type, mask, state);
}
inline bool canScroll(IUIAutomationScrollPattern* scroll) {
    BOOL h{}, v{};
    return scroll && SUCCEEDED(scroll->get_CurrentHorizontallyScrollable(&h)) &&
           SUCCEEDED(scroll->get_CurrentVerticallyScrollable(&v)) && (h || v);
}

inline void addActions(Node const& n, Ref& saved, Text& scrollTarget, Array const& actions) {
    if (saved.writable) actions.Append(JsonValue::CreateStringValue(L"setValue"));
    saved.activation = activation(n);
    if (!saved.activation.empty()) actions.Append(JsonValue::CreateStringValue(saved.activation));
    if (n.key.patterns & Scroll) {
        auto scroll = pattern<IUIAutomationScrollPattern>(n.element.get(), UIA_ScrollPatternId);
        if (canScroll(scroll.get())) scrollTarget = n.lineage;
    }
    saved.scrollTarget = scrollTarget;
    if (!scrollTarget.empty()) actions.Append(JsonValue::CreateStringValue(L"scroll"));
}

class TreeReader {
    Limits limits;
    Bounds bounds;
    DWORD pid;
public:
    TreeReader(Object const& p, Bounds b, DWORD target) : limits(p), bounds(b), pid(target) {}
    Object read(HWND hwnd, uint32_t windowId, History& history) {
        auto remaining = limits;
        bool truncated = false;
        Array nodes;
        Snapshot snapshot;
        snapshot.bounds = bounds;
        snapshot.popups = popupFrames(hwnd, pid);
        Text tree;
        auto scan = [&](HWND root) {
            if (!remaining.nodes) { truncated = true; return; }
            auto budget = remaining;
            // Leave room for the open menus even in a large document tree.
            if (root == hwnd && !snapshot.popups.empty())
                budget.nodes -= std::min(budget.nodes / 2, uint32_t(snapshot.popups.size()) * 48);
            WindowTree view(root, pid, budget, hwnd);
            std::vector<Text> scrollTargets;
            view.scan([&](Path const& path) {
                auto const& n = path.back();
                if (!n.valid) return;
                auto e = n.element.get();
                Object node;
                Text ref = L"e" + std::to_wstring(nodes.Size() + 1);
                put(node, L"ref", ref);
                BString role;
                e->get_CachedLocalizedControlType(&role.data);
                auto roleText = role.text(80);
                put(node, L"role", roleText);
                put(node, L"title", n.key.name);
                tree.append((path.size() - 1) * 2, L' ');
                tree += roleText + L" " + Text(JsonValue::CreateStringValue(n.key.name).Stringify()) +
                        L" [ref=" + ref + (n.enabled ? L"]\n" : L" disabled]\n");
                flag(node, L"enabled", n.enabled);
                BOOL focus{};
                if (SUCCEEDED(e->get_CachedHasKeyboardFocus(&focus))) flag(node, L"focused", focus != FALSE);
                RECT r{};
                if (SUCCEEDED(e->get_CachedBoundingRectangle(&r)) && r.right > r.left && r.bottom > r.top) {
                    auto s = bounds.scale();
                    node.SetNamedValue(L"bounds", rect((double(r.left) - bounds.x) / s,
                        (double(r.top) - bounds.y) / s, (double(r.right) - r.left) / s,
                        (double(r.bottom) - r.top) / s));
                }
                Array actions;
                Ref saved{n.key};
                if (root != hwnd) saved.popup = root;
                for (size_t i = 1; i < path.size(); ++i) saved.ancestors.push_back(path[i-1].lineage);
                scrollTargets.resize(path.size());
                scrollTargets.back() = path.size() == 1 ? Text{} : scrollTargets[path.size()-2];
                bool actionable = !n.lineage.empty() && std::all_of(path.begin(), path.end(),
                    [](Node const& part){ return part.enabled; });
                if (n.key.patterns & Value) {
                    auto value = pattern<IUIAutomationValuePattern>(e, UIA_ValuePatternId);
                    BOOL locked = TRUE;
                    BString text;
                    auto status = value ? readValue(e, value.get(), text) : E_FAIL;
                    if (status == HRESULT_FROM_WIN32(ERROR_FILE_TOO_LARGE)) {
                        saved.original.tooLarge = true;
                        flag(node, L"valueTooLarge", true);
                    } else if (SUCCEEDED(status)) {
                        put(node, L"value", text.text(200));
                        if (actionable && n.key.type == UIA_EditControlTypeId &&
                            SUCCEEDED(value->get_CurrentIsReadOnly(&locked)) && !locked) {
                            saved.original = fieldValue(text);
                            saved.writable = !saved.original.tooLarge;
                            if (saved.original.tooLarge) flag(node, L"valueTooLarge", true);
                        }
                    }
                }
                if (actionable) addActions(n, saved, scrollTargets.back(), actions);
                if (!n.lineage.empty()) snapshot.refs.emplace(ref, std::move(saved));
                node.SetNamedValue(L"actions", actions);
                nodes.Append(node);
            });
            view.checkRoot();
            truncated |= view.truncated;
            remaining.nodes -= view.count();
        };
        scan(hwnd);
        for (auto& popup : snapshot.popups) scan(popup.window);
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
