/** The system a Chromium browser says it runs on, such as "Android", or null in any other browser. */
export function chromiumPlatform(): string | null {
  const { userAgentData } = navigator as Navigator & {
    readonly userAgentData?: {
      readonly brands?: ReadonlyArray<{ readonly brand: string }>;
      readonly platform?: string;
    };
  };
  const isChromium = userAgentData?.brands?.some(({ brand }) => brand === "Chromium") ?? false;
  return isChromium ? (userAgentData?.platform ?? "") : null;
}
