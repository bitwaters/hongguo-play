import type { Track } from "../../../packages/contracts/index.ts";

// canPlayType may accept the MP4 container without a usable HEVC decoder.
// Only act on consistent negative answers with a working AVC control. Do not
// interpret missing API support, timeouts or power efficiency as decode failure.
export async function negativeHEVC(track: Track) {
  if (!navigator.mediaCapabilities?.decodingInfo) return false;
  const query = async (codec: string) => {
    const result = await navigator.mediaCapabilities.decodingInfo({
      type: "file",
      video: {
        contentType: 'video/mp4; codecs="' + codec + '"',
        width: track.width,
        height: track.height,
        bitrate: track.bitrate || 2000000,
        framerate: 30,
      },
      audio: {
        contentType: 'audio/mp4; codecs="mp4a.40.2"',
        bitrate: 96000,
        channels: "2",
        samplerate: 44100,
      },
    });
    return result.supported;
  };
  let timer: number | undefined;
  try {
    return await Promise.race([
      Promise.all(
        ["hvc1.1.6.L93.B0", "hvc1.1.6.L120.B0", "avc1.640028"].map(query),
      ).then(
        ([low, high, control]) =>
          low === false && high === false && control === true,
      ),
      new Promise<boolean>((resolve) => {
        timer = window.setTimeout(() => resolve(false), 150);
      }),
    ]);
  } catch {
    return false;
  } finally {
    window.clearTimeout(timer);
  }
}
