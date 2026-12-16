/**
 * Settings › Browser: the desktop app's built-in browser. Where links open,
 * the size new tabs open at and the address bar's search engine, then which
 * sites agents may visit and the browser's sign-ins. Outside the desktop app
 * the page draws only a note.
 */
import {
  AgentBrowserSitesRow,
  BrowserPageSizeRow,
  BrowserSearchEngineRow,
  BrowserSignInsRow,
  ClearBrowserDataRow,
  OpenLinksRow,
} from "./SettingsPanels";
import {
  SettingsGroup,
  SettingsPageContainer,
  SettingsPageHeader,
  SettingsSection,
} from "./settingsLayout";
import { BrowserStorage } from "./BrowserStorage";
import { ShownPlace, useSettingsPlaceShown } from "./settingsPlaceAvailability";

export function BrowserSettingsPanel() {
  const shown = useSettingsPlaceShown();
  return (
    <SettingsPageContainer>
      <SettingsPageHeader section="/settings/browser" />
      {shown("settings.browser") ? (
        <>
          <SettingsSection place="browser.linksAndPages">
            <ShownPlace place="general.openLinksIn">
              <OpenLinksRow />
            </ShownPlace>
            <ShownPlace place="general.browserPageSize">
              <BrowserPageSizeRow />
            </ShownPlace>
            <ShownPlace place="general.browserSearchEngine">
              <BrowserSearchEngineRow />
            </ShownPlace>
          </SettingsSection>
          <SettingsSection place="browser.sitesAndSignIns">
            <ShownPlace place="general.sitesAgentsCanVisit">
              <AgentBrowserSitesRow />
            </ShownPlace>
            <ShownPlace place="general.browserSignIns">
              <BrowserSignInsRow />
            </ShownPlace>
            <ShownPlace place="general.clearBrowserData">
              <ClearBrowserDataRow />
            </ShownPlace>
          </SettingsSection>
          <BrowserStorage />
        </>
      ) : (
        <SettingsGroup>
          <p className="px-3.5 py-2.5 text-[12.5px] leading-[18px] text-muted-foreground">
            The built-in browser is part of the Threadlines desktop app.
          </p>
        </SettingsGroup>
      )}
    </SettingsPageContainer>
  );
}
