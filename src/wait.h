#pragma once

#include <functional>

/// Runs something on another thread and waits for it. The page stays alive
/// meanwhile, but doesn't take input.
///
/// Waiting for a thread as usual blocks the browser's main thread, which other
/// threads need for starting threads.
void WaitInBackground(std::function<void()> work);

/// Makes sure that this many threads can be started right away. The browser needs
/// the main thread for starting others, so waiting for one of those deadlocks.
/// The page always keeps a few in reserve (threads.js).
void PrepareThreads(int count);
