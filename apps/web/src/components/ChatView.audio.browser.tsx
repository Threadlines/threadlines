import { expect, it } from "vite-plus/test";

import { readComposerAttachment } from "./ChatView.logic";

// Short, silent Opus and solid red VP8 WebM files generated with ffmpeg.
const audio =
  "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQRChYECGFOAZwH/////////EU2bdKtNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHGTbuMU6uEElTDZ1OsggEw7AEAAAAAAABoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmoCrXsYMPQkBNgIRMYXZmV0GETGF2ZkSJiEBUAAAAAAAAFlSua+WuAQAAAAAAAFzXgQFzxYgAAAAAAAAAAZyBACK1nIN1bmSIgQCGhkFfT1BVU1aqg2MuoFa7hATEtACDgQLhkZ+BAbWIQNdwAAAAAABiZIEQY6KTT3B1c0hlYWQBATgBwF0AAAAAABJUw2etc3OqY8CLY8WIAAAAAAAAAAFnyJlFo4dFTkNPREVSRIeMTGF2YyBsaWJvcHVzH0O2dbzngQCjh4EAAIDY//6jh4EAFYDY//6jh4EAKYDY//6jh4EAPYDY//6gk6GHgQBRANj//puBB3WihADN/mA=";
const video =
  "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwH/////////EU2bdKtNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHGTbuMU6uEElTDZ1OsggET7AEAAAAAAABoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmoCrXsYMPQkBNgIRMYXZmV0GETGF2ZkSJiEBJAAAAAAAAFlSua8iuAQAAAAAAAD/XgQFzxYgAAAAAAAAAAZyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhAJiWgDgkLCBELqBEJqBAlWwhFW5gQESVMNnrHNzqWPAi2PFiAAAAAAAAAABZ8iYRaOHRU5DT0RFUkSHi0xhdmMgbGlidnB4H0O2dcLngQCjvYEAAIDwAgCdASoQABAAAEcIhYWIhYSIAgICdaoD+AP6Ag1NGAD+/W7z/+OZNzDE/45t//FhPA4oyP/xUQA=";

it("distinguishes an audio recording picked as video/webm from a video", async () => {
  for (const [content, expected] of [
    [audio, "audio/webm"],
    [video, "video/webm"],
    [btoa("bad"), "video/webm"],
  ] as const) {
    const bytes = Uint8Array.from(atob(content), (c) => c.charCodeAt(0));
    const file = new File([bytes], "clip.webm", { type: "video/webm" });
    const upload = await readComposerAttachment({
      id: "clip",
      name: file.name,
      type: "file",
      kind: "other",
      file,
      mimeType: file.type,
      sizeBytes: file.size,
    });
    expect(upload.mimeType).toBe(expected);
    expect(upload.dataUrl).toBe("data:" + expected + ";base64," + content);
  }
});
