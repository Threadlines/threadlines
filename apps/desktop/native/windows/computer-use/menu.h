#pragma once
#include "actions.h"

namespace tl {
inline Text menuTitle(Text title, bool caption) {
    if (caption) {
        title.resize(std::min(title.size(), title.find(L'\t')));
        Text plain;
        for (size_t i = 0; i < title.size(); ++i) {
            if (title[i] == L'&' && (++i == title.size())) break;
            plain += title[i];
        }
        title = std::move(plain);
    }
    auto trimEnd = [&] { while (!title.empty() && iswspace(title.back())) title.pop_back(); };
    trimEnd();
    if (title.ends_with(L"...")) title.resize(title.size()-3);
    else if (title.ends_with(L"\u2026")) title.pop_back();
    trimEnd();
    auto first = std::find_if_not(title.begin(), title.end(), [](wchar_t c){ return iswspace(c); });
    return lower(Text(first, title.end()));
}

struct MenuStep {
    HMENU parent, child;
    UINT position, command;
    bool operator==(MenuStep const&) const = default;
};
inline const Failure missingMenu{L"TARGET_NOT_FOUND", L"Menu command not found."};
inline const Failure customMenu{L"NEEDS_FOREGROUND", L"This menu is unavailable in the background."};

inline MenuStep findMenuStep(HMENU menu, Text const& title) {
    auto count = GetMenuItemCount(menu);
    if (count < 1 || count > 1024) throw missingMenu;
    std::optional<MenuStep> match;
    for (UINT i = 0; i < UINT(count); ++i) {
        wchar_t label[1024]{};
        MENUITEMINFOW item{sizeof(item)};
        item.fMask = MIIM_STRING | MIIM_FTYPE | MIIM_SUBMENU | MIIM_STATE | MIIM_ID;
        item.dwTypeData = label;
        item.cch = 1024;
        if (!GetMenuItemInfoW(menu, i, TRUE, &item)) throw missingMenu;
        if ((item.fType & MFT_SEPARATOR) || item.cch >= 1023 || menuTitle(label, true) != title) continue;
        if (match) throw missingMenu;
        if (item.fState & (MFS_DISABLED | MFS_GRAYED))
            throw Failure{L"TARGET_DISABLED", L"The menu command is disabled."};
        match = MenuStep{menu, item.hSubMenu, i, item.wID};
    }
    if (!match) throw missingMenu;
    return *match;
}

inline Object menuCommand(HWND hwnd, DWORD pid, History& history, Object const& params,
                          std::function<void()> const& revalidate) {
    auto path = params.GetNamedArray(L"menuPath");
    if (!path.Size() || path.Size() > 6) invalid();
    std::vector<Text> titles;
    for (auto value : path) {
        Text text(value.GetString());
        if (text.empty() || text.size() > 160 || text.find(L'\0') != Text::npos ||
            iswspace(text.front()) || iswspace(text.back())) invalid();
        titles.push_back(menuTitle(text, false));
        if (titles.back().empty()) invalid();
    }
    auto check = [&] {
        checkWindow(hwnd, pid);
        if (!IsWindowEnabled(hwnd) || IsIconic(hwnd))
            throw Failure{L"TARGET_DISABLED", L"The window is minimized or disabled."};
    };
    check();
    auto bar = GetMenu(hwnd);
    if (!bar) throw customMenu;
    std::vector<MenuStep> steps;
    auto current = bar;
    for (auto& title : titles) {
        auto step = findMenuStep(current, title);
        steps.push_back(step);
        if (steps.size() == titles.size()) break;
        if (!step.child) throw missingMenu;
        check();
        if (GetMenu(hwnd) != bar || !SendMessageTimeoutW(hwnd, WM_INITMENUPOPUP,
                reinterpret_cast<WPARAM>(step.child), MAKELPARAM(step.position, FALSE),
                SMTO_ABORTIFHUNG | SMTO_BLOCK, 500, nullptr)) throw customMenu;
        current = step.child;
    }
    auto leaf = steps.back();
    if (leaf.child || !leaf.command || leaf.command >= 0xffff) throw missingMenu;
    MENUINFO info{sizeof(info), MIM_STYLE};
    // Initialization can replace a submenu, change the command or disable an ancestor.
    revalidate();
    check();
    if (GetMenu(hwnd) != bar) throw missingMenu;
    if (!GetMenuInfo(bar, &info) || (info.dwStyle & MNS_NOTIFYBYPOS)) throw customMenu;
    for (size_t i = 0; i < steps.size(); ++i)
        if (findMenuStep(steps[i].parent, titles[i]) != steps[i]) throw missingMenu;
    RECT r{};
    if (publishTarget && GetMenuItemRect(hwnd, bar, steps.front().position, &r) && !IsRectEmpty(&r))
        publishTarget(hwnd, POINT{std::midpoint(r.left, r.right), std::midpoint(r.top, r.bottom)});
    check();
    if (!PostMessageW(hwnd, WM_COMMAND, MAKEWPARAM(leaf.command, 0), 0)) throw customMenu;
    history.invalidate();
    Object result;
    put(result, L"mode", L"background_menu");
    flag(result, L"dispatched", true);
    return result;
}
} // namespace tl
