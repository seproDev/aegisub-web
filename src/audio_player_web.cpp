// Audio output through the Web Audio API.
//
// A thread decodes ahead into a ring buffer in shared memory, and an
// AudioWorklet reads from it directly. Neither side ever waits for the browser's
// main thread, so playback doesn't stutter while the UI is busy.

#include "include/aegisub/audio_player.h"

#include <libaegisub/audio/provider.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <mutex>
#include <thread>
#include <vector>

#include <emscripten.h>
#include <emscripten/threading.h>

namespace {
constexpr uint32_t ring_frames = 1 << 14; // must be a power of two

/// Shared with the worklet, which addresses the fields as an Int32Array.
/// Positions count frames since playback started and are allowed to wrap.
/// It is followed by the samples, with the channels interleaved.
struct Ring {
	std::atomic<uint32_t> written;
	std::atomic<uint32_t> played;
	std::atomic<uint32_t> generation; ///< odd while playing; changes on every start and stop
	std::atomic<uint32_t> end;        ///< frame at which playback ends
};
}

EM_JS(int, web_audio_open, (int rate, Ring *ring, int16_t *samples, int frames, int channels), {
	try {
		const ctx = new AudioContext({ sampleRate: rate, latencyHint: 'interactive' });
		const code = `
			registerProcessor('aegisub-output', class extends AudioWorkletProcessor {
				constructor(o) {
					super();
					const { memory, ring, samples, frames, channels } = o.processorOptions;
					this.state = new Int32Array(memory, ring, 4);
					this.samples = new Int16Array(memory, samples, frames * channels);
					this.channels = channels;
					this.mask = frames - 1;
				}
				process(inputs, [out]) {
					const gen = Atomics.load(this.state, 2);
					if (!(gen & 1)) return true;
					const pos = Atomics.load(this.state, 1);
					const end = Atomics.load(this.state, 3);
					let n = (Atomics.load(this.state, 0) - pos) | 0;
					n = Math.max(0, Math.min(n, (end - pos) | 0, out[0].length));
					for (let c = 0; c < this.channels; ++c)
						for (let i = 0; i < n; ++i) out[c][i] = this.samples[((pos + i) & this.mask) * this.channels + c] / 32768;
					// Don't move the position of a playback which was started in the meantime
					if (Atomics.load(this.state, 2) === gen) Atomics.compareExchange(this.state, 1, pos, (pos + n) | 0);
					return true;
				}
			});`;
		const players = Module.audioPlayers || (Module.audioPlayers = new Map());
		const id = Module.nextAudioPlayer = (Module.nextAudioPlayer || 0) + 1;
		players.set(id, ctx);
		const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
		ctx.audioWorklet.addModule(url).then(() => {
			if (ctx.state === 'closed') return;
			new AudioWorkletNode(ctx, 'aegisub-output', {
				numberOfInputs: 0, outputChannelCount: [channels], // Aegisub mixes down to stereo itself
				processorOptions: { memory: wasmMemory.buffer, ring: ring >>> 0, samples: samples >>> 0, frames, channels },
			}).connect(ctx.destination);
		}).catch((e) => console.error('[aegisub] audio output failed:', e)).finally(() => URL.revokeObjectURL(url));
		return id;
	} catch (e) {
		console.error('[aegisub] audio output failed:', e);
		return 0;
	}
})

EM_JS(void, web_audio_resume, (int id), {
	const ctx = Module.audioPlayers.get(id);
	if (ctx && ctx.state === 'suspended') ctx.resume();
})

EM_JS(double, web_audio_latency, (int id), {
	// Asking Firefox while sound is playing can block the page forever: it waits for the
	// audio thread, which waits for a lock held here. This is what it typically answers.
	if (navigator.userAgent.includes('Firefox')) return 0.035;
	const ctx = Module.audioPlayers.get(id);
	return ctx ? (ctx.outputLatency || ctx.baseLatency || 0) : 0;
})

EM_JS(void, web_audio_close, (int id), {
	const ctx = Module.audioPlayers.get(id);
	Module.audioPlayers.delete(id);
	if (ctx) ctx.close();
})

namespace {
class WebAudioPlayer final : public AudioPlayer {
	agi::AudioProvider *provider;
	const size_t channels;
	// The worklet may still run once after the context is closed, so these are never freed
	Ring *ring;
	int16_t *samples;
	int id;

	std::mutex mutex;
	std::condition_variable wake;
	bool quit = false;
	int64_t start = 0;
	int64_t end = 0;
	std::atomic<double> volume{1.};
	std::thread decoder;

	bool Active() const { return ring->generation & 1; }

	void Decode() {
		constexpr size_t block = 1024;
		std::vector<int16_t> buf(block * channels);
		std::unique_lock<std::mutex> lock(mutex);
		while (!quit) {
			uint32_t written = ring->written;
			int64_t left = Active() ? end - start - int64_t(written) : 0;
			uint32_t space = ring_frames - (written - ring->played);
			if (left <= 0 || space < block) {
				wake.wait_for(lock, std::chrono::milliseconds(left > 0 ? 10 : 500));
				continue;
			}

			size_t n = std::min<int64_t>(left, block);
			int64_t pos = start + written;
			uint32_t generation = ring->generation;
			lock.unlock();
			provider->GetAudioWithVolume(buf.data(), pos, n, volume);
			lock.lock();
			if (ring->generation != generation) continue;

			for (size_t i = 0; i < n; ++i)
				std::copy_n(&buf[i * channels], channels, &samples[((written + i) & (ring_frames - 1)) * channels]);
			ring->written = written + n;
		}
	}

public:
	WebAudioPlayer(agi::AudioProvider *provider)
	: provider(provider)
	, channels(provider->GetChannels())
	, ring(new Ring{})
	, samples(new int16_t[ring_frames * channels]())
	, id(web_audio_open(provider->GetSampleRate(), ring, samples, ring_frames, channels))
	{
		if (!id) throw AudioPlayerOpenError("The browser refused to open an audio output");
		decoder = std::thread([this] { Decode(); });
	}

	~WebAudioPlayer() {
		Stop();
		{
			std::lock_guard<std::mutex> lock(mutex);
			quit = true;
		}
		wake.notify_all();
		decoder.join();
		web_audio_close(id);
	}

	void Play(int64_t new_start, int64_t count) override {
		Stop();
		{
			std::lock_guard<std::mutex> lock(mutex);
			start = new_start;
			end = new_start + count;
			ring->written = 0;
			ring->played = 0;
			ring->end = uint32_t(count);
			++ring->generation;
		}
		wake.notify_all();
		web_audio_resume(id); // browsers keep audio suspended until the user interacts
	}

	void Stop() override {
		std::lock_guard<std::mutex> lock(mutex);
		if (Active()) ++ring->generation;
	}

	bool IsPlaying() override {
		if (Active() && int64_t(ring->played) >= end - start) Stop();
		return Active();
	}

	int64_t GetEndPosition() override { return end; }

	int64_t GetCurrentPosition() override {
		if (!IsPlaying()) return 0;
		// Report what is being heard, not what was handed to the audio device
		int64_t latency = web_audio_latency(id) * provider->GetSampleRate();
		return start + std::max<int64_t>(0, int64_t(ring->played) - latency);
	}

	void SetEndPosition(int64_t pos) override {
		std::lock_guard<std::mutex> lock(mutex);
		end = pos;
		ring->end = uint32_t(std::max<int64_t>(0, pos - start));
		wake.notify_all();
	}

	void SetVolume(double vol) override { volume = vol; }
};
}

std::unique_ptr<AudioPlayer> CreateWebAudioPlayer(agi::AudioProvider *provider, wxWindow *) {
	return std::make_unique<WebAudioPlayer>(provider);
}
