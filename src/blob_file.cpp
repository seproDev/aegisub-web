// Exposes a browser File as a read-only file in the virtual filesystem without
// copying it into memory, so that videos of any size can be opened, and any
// number of fonts.
// See blob_file.js for the other half.

#include "backend.h"
#include "memory_backend.h"
#include "paths.h"
#include "wasmfs.h"

#include <emscripten.h>
#include <emscripten/threading.h>

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstring>
#include <list>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

// The worker in blob_file.js writes the data to out and then the length, or -1, to done
EM_JS(void, blob_request, (const char *channel, int id, double start, double end, uint8_t *out, int *done), {
	const request = { id, start, end, out, done };
	if (ENVIRONMENT_IS_PTHREAD) (Module.blobReader ??= new BroadcastChannel(UTF8ToString(channel))).postMessage(request);
	else Module.blobReader.postMessage(request);
})

namespace {
using namespace wasmfs;

constexpr off_t block_size = 1 << 20;
constexpr size_t cache_size = 24 << 20; // for all files together

struct Block {
	const void *file;
	off_t index;
	std::shared_ptr<std::vector<uint8_t>> data;
};

std::mutex cache_mutex;
std::list<Block> cache; // most recently used first
size_t cached = 0;

class BlobFile final : public DataFile {
	std::string channel;
	int id;
	off_t size;

	bool read_range(off_t start, off_t end, uint8_t *out) {
		constexpr int waiting = -2;
		std::atomic<int> done = waiting;
		blob_request(channel.c_str(), id, start, end, out, reinterpret_cast<int *>(&done));
		while (done == waiting) emscripten_futex_wait(&done, waiting, INFINITY);
		return done == end - start;
	}

	std::shared_ptr<std::vector<uint8_t>> get_block(off_t index) {
		{
			std::lock_guard lock(cache_mutex);
			auto it = std::find_if(cache.begin(), cache.end(), [&](Block const& b) { return b.file == this && b.index == index; });
			if (it != cache.end()) {
				cache.splice(cache.begin(), cache, it);
				return it->data;
			}
		}

		off_t start = index * block_size, end = std::min(start + block_size, size);
		auto data = std::make_shared<std::vector<uint8_t>>(end - start);
		if (!read_range(start, end, data->data())) return nullptr;

		std::lock_guard lock(cache_mutex);
		cache.push_front({this, index, data});
		cached += data->size();
		while (cached > cache_size) {
			cached -= cache.back().data->size();
			cache.pop_back();
		}
		return data;
	}

	int open(oflags_t) override { return 0; }
	int close() override { return 0; }
	int flush() override { return 0; }
	off_t getSize() override { return size; }
	int setSize(off_t) override { return -EROFS; }
	ssize_t write(const uint8_t *, size_t, off_t) override { return -EROFS; }

	ssize_t read(uint8_t *buf, size_t len, off_t offset) override {
		if (offset >= size) return 0;
		len = std::min<off_t>(len, size - offset);
		size_t done = 0;
		while (done < len) {
			auto block = get_block((offset + done) / block_size);
			if (!block) return done ? ssize_t(done) : -EIO;
			size_t skip = (offset + done) % block_size;
			size_t n = std::min(len - done, block->size() - skip);
			memcpy(buf + done, block->data() + skip, n);
			done += n;
		}
		return done;
	}

public:
	BlobFile(backend_t backend, std::string channel, int id, off_t size)
	: DataFile(0444, backend), channel(std::move(channel)), id(id), size(size) { }

	~BlobFile() {
		std::lock_guard lock(cache_mutex);
		std::erase_if(cache, [&](Block const& b) {
			if (b.file != this) return false;
			cached -= b.data->size();
			return true;
		});
	}
};
}

/// Called by mountBlob in blob_file.js
extern "C" EMSCRIPTEN_KEEPALIVE int aegisub_mount_blob(const char *directory, const char *name, const char *channel, int id, double size) {
	auto parsed = path::parseFile(directory);
	if (auto err = parsed.getError()) return err;
	auto dir = parsed.getFile()->dynCast<Directory>();
	if (!dir) return -ENOTDIR;
	auto locked = dir->locked();
	if (locked.getChild(name)) return -EEXIST;
	return locked.mountChild(name, std::make_shared<BlobFile>(dir->getBackend(), channel, id, off_t(size))) ? 0 : -EIO;
}
