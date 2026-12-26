/** The logo index.html opens with, drawn the same by the app until it has its frame to show. */
export function SplashScreen() {
  return (
    <div className="flex min-h-full items-center justify-center">
      <div
        className="flex size-24 items-center justify-center"
        aria-label="Threadlines splash screen"
      >
        <img alt="Threadlines" className="size-16 object-contain" src="/splash-icon.png" />
      </div>
    </div>
  );
}
