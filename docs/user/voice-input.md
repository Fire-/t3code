# Voice input

Press the microphone or `mod+shift+d` on web or desktop. **Stop** lets you review the draft. **Send** finishes and submits immediately. Escape discards. Browser recording needs HTTPS or localhost. Use desktop for remote HTTP hosts.

## Choose where audio goes

Open **Settings → Voice → Transcribe with** (**Transcribe on** on mobile).

- **On device**. Mobile defaults to local recognition on iOS 26+ or Android 12+ with compatible Google speech services. Keep Android open. macOS 26+ desktop also offers Apple Speech.
- **Connected environment**. Select the machine and download a model there. The host discards audio after transcription and won't silently switch hosts. M4A needs FFmpeg on the host's `PATH`.
- **Cloud**. Configure a key or [secret](./secrets.md) on the environment. It forwards audio to OpenAI, Grok, OpenRouter or ElevenLabs.

**Clean up transcripts** sends the transcript and surrounding draft to a [text generation model](./text-generation.md), even after local dictation. Leave it off to avoid that extra request.

## Send a recording

Enable **Raw audio** for compatible models. Recordings can upload as soon as attached, skip transcription and remain in sent messages. Other models still dictate. Codex needs a CLI connection for audio. [Antigravity](./providers-antigravity.md#skills-and-attachments) allows 20 MiB per audio file. Audio-capable ACP agents receive up to 10 MiB of WAV per message.

## Dictation recovery

- T3 Code doesn't limit how long you record, but a cloud provider can reject or time out on a long recording. OpenAI accepts about 13 minutes, and OpenRouter can time out sooner. For long dictations, use a connected environment with **Streaming transcription** on. Without streaming, the browser holds the whole recording in memory (about 230 MB per hour) until you stop.
- If the environment restarts or drops its connection while you dictate, keep talking or press **Stop**: T3 Code transcribes the recording once the environment is back. Keep the page open until then. With **Streaming transcription** on, this covers dictations up to 30 minutes; a longer one is lost if the connection drops.

## Troubleshooting

Under **Settings → Voice → Advanced**, use **Test microphone** for local playback, check microphone priority and choose **Models → Use model** after downloading. Add unusual terms to your dictionary. To hide the microphone turn off both transcription and raw audio, or disable **Enable dictation** on mobile.
