#pragma once
#include "snapshot.h"

namespace tl {
inline const Failure unsafeOcr{L"OCR_UNAVAILABLE",
    L"Windows could not safely mask sensitive controls. Use a snapshot without OCR."};

// Scan the raw tree independently of the caller's node and depth limits.
// Include embedded providers even when they cannot supply actionable UIA refs.
// Never request a name, value or text pattern for this pass.
class OcrMasks {
    std::vector<RECT> regions;
    bool incomplete{};

    void inspect(Element const& node) {
        if (!node) throw unsafeOcr;
        BOOL password{};
        auto known = SUCCEEDED(node->get_CachedIsPassword(&password));
        BString id;
        if (FAILED(node->get_CachedAutomationId(&id.data)) || id.size() > 256 ||
            sensitive(known, password != FALSE, id.text(256))) {
            RECT area{};
            if (FAILED(node->get_CachedBoundingRectangle(&area)) || IsRectEmpty(&area)) throw unsafeOcr;
            regions.push_back(area);
        }
    }
    static BOOL CALLBACK checkEdit(HWND child, LPARAM context) noexcept {
        auto& self = *reinterpret_cast<OcrMasks*>(context);
        try {
            if (GetWindowLongPtrW(child, GWL_STYLE) & ES_PASSWORD) {
                auto cls = lower(windowClass(child));
                if (cls == L"edit" || cls.starts_with(L"richedit")) {
                    RECT area{};
                    if (!GetWindowRect(child, &area) || IsRectEmpty(&area)) throw unsafeOcr;
                    self.regions.push_back(area);
                }
            }
            return TRUE;
        } catch (...) {
            self.incomplete = true;
            return FALSE;
        }
    }
public:
    explicit OcrMasks(HWND hwnd) {
        auto uia = automation();
        com_ptr<IUIAutomationCondition> raw;
        check_hresult(uia->get_RawViewCondition(raw.put()));
        com_ptr<IUIAutomationCacheRequest> cache;
        check_hresult(uia->CreateCacheRequest(cache.put()));
        check_hresult(cache->put_TreeFilter(raw.get()));
        check_hresult(cache->put_TreeScope(TreeScope_Element));
        check_hresult(cache->put_AutomationElementMode(AutomationElementMode_None));
        for (auto key : {UIA_IsPasswordPropertyId, UIA_AutomationIdPropertyId, UIA_BoundingRectanglePropertyId})
            check_hresult(cache->AddProperty(key));

        // Batch the three properties for this window. Large documents would
        // otherwise need two cross-process navigation calls per node.
        Element root;
        check_hresult(uia->ElementFromHandle(hwnd, root.put()));
        if (!root) throw unsafeOcr;
        com_ptr<IUIAutomationElementArray> nodes;
        check_hresult(root->FindAllBuildCache(TreeScope_Subtree, raw.get(), cache.get(), nodes.put()));
        int count{};
        if (!nodes || FAILED(nodes->get_Length(&count)) || count <= 0 || count > 65536) throw unsafeOcr;
        for (int i = 0; i < count; ++i) {
            Element node;
            check_hresult(nodes->GetElement(i, node.put()));
            inspect(node);
        }
        checkEdit(hwnd, reinterpret_cast<LPARAM>(this));
        EnumChildWindows(hwnd, checkEdit, reinterpret_cast<LPARAM>(this));
        if (incomplete) throw unsafeOcr;
    }
    bool matches(OcrMasks const& other) const {
        return std::equal(regions.begin(), regions.end(), other.regions.begin(), other.regions.end(),
            [](RECT const& a, RECT const& b) { return EqualRect(&a, &b) != FALSE; });
    }
    static void mask(std::vector<uint8_t>& pixels, Bounds b, RECT area) {
        // UIA returns physical screen pixels. Pad the edges before downsampling.
        auto x = [&](int64_t v) { return int(std::clamp<int64_t>(v - b.x, 0, b.width)); };
        auto y = [&](int64_t v) { return int(std::clamp<int64_t>(v - b.y, 0, b.height)); };
        int left = x(area.left - 2LL), right = x(area.right + 2LL);
        for (int row = y(area.top - 2LL); row < y(area.bottom + 2LL); ++row)
            memset(pixels.data() + (size_t(row) * b.width + left) * 4, 0, (right - left) * 4);
    }
    void apply(std::vector<uint8_t>& pixels, Bounds b) const {
        for (auto area : regions) mask(pixels, b, area);
    }
};

} // namespace tl
