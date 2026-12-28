"use client";

/** Wait for a video attachment's transcript and say how it went, for the composer chip. Null if aborted. */
export async function pollRecordingTranscript(attachmentId: string, signal?: AbortSignal): Promise<string | null> {
  // About 10 minutes of 25-second holds.
  for (let i = 0; i < 24; i++) {
    if (signal?.aborted) return null;
    let body: { status?: string; error?: string | null } = {};
    try {
      const res = await fetch(`/api/attachments/${attachmentId}/recording?wait=25`, { signal });
      if (!res.ok) return res.status === 404 ? "Ready" : "Ready (no transcript)";
      body = await res.json();
    } catch {
      if (signal?.aborted) return null;
      await new Promise((r) => setTimeout(r, 3000));
      continue;
    }
    if (body.status === "processing") continue;
    if (body.status === "ready") return "Transcript ready";
    if (body.status === "no_audio") return "Ready (no audio)";
    return "Ready (no transcript)";
  }
  return "Still transcribing";
}
