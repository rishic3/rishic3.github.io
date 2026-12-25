---
title: "Pinned Memory: Who Cares, and How to Get It Faster"
date: "2026-07-31"
type: "post"
tags: ["operating-systems", "gpus"]
description: "Why pinned memory matters for GPUs and how to optimize allocation time."
---

This writeup was motivated by [cudf#23457](https://github.com/rapidsai/cudf/pull/23457), an optimization of pinned memory initialization times in [cuDF](https://docs.rapids.ai/api/cudf/stable/). I had some fun learning about the Linux kernel.

---

## Pinned Memory: Who Cares

From a program's point of view, memory looks like a continuous sequence of addresses. You request an arbitrary chunk of memory with `malloc(n)`, and the allocator gives you a buffer of `n` continuous memory addresses, each pointing to a byte.

```cpp
unsigned char *p = malloc(5);
for (int i = 0; i < n; ++i) printf("%p ", (void *)(p+i));
// 0x1011fdba0 0x1011fdba1 0x1011fdba2 0x1011fdba3 0x1011fdba4
```

These are just *virtual addresses*, and their continuity is an illusion created by the OS. Beneath this virtual address space, the operating system considers memory as a sequence of fixed-size chunks called *pages*. These virtual pages are mapped to *physical page frames* somewhere in RAM, which hold the actual bytes.

![Memory virtualization via paging.](images/paging-page-tables.png)
{caption: Virtual pages are mapped to physical page frames via page tables. ([Source](https://os.phil-opp.com/paging-introduction/)).}

This layer of indirection enables the OS to swap pages to disk to save space, or migrate pages to other processors for better locality, without disrupting the continuity of our virtual address space. **Pinned memory** refers to pages that are **physically fixed to a page frame in RAM**[^pinned-vs-page-locked]. In other words, pinned pages will never be swapped or migrated.

> So why does pinned memory matter for GPUs?

Invariably, working with GPUs requires transferring data between the CPU and GPU. This generally boils down to some form of [`cudaMemcpy`](https://docs.nvidia.com/cuda/cuda-runtime-api/cuda_runtime_api/group__CUDART__MEMORY.html#group__cudart__memory_1gac263dbe6574220cc776b45438fc351e8). For instance:

```cpp
// Reserve and set some host memory.
int *h_arr = (int*)malloc(bytes);
memset(h_arr, 0, bytes);

// Reserve some device memory.
int *d_arr;
cudaMalloc((int**)&d_arr, bytes);

cudaMemcpy(d_arr, h_arr, bytes, cudaMemcpyHostToDevice);  // host -> device
foo<<<grid, block, 0>>>(d_arr);                           // do something on the GPU
cudaMemcpy(h_arr, d_arr, bytes, cudaMemcpyDeviceToHost);  // device -> host
```

This calls into the GPU's [DMA (Direct Memory Access) engine](https://en.wikipedia.org/wiki/Direct_memory_access), which initiates the copy over PCIe. As its name implies, the DMA engine needs *direct* access to physical host memory — it doesn't go through the host virtual memory system[^iommu].

Thus, the DMA engine takes a range of *physical bytes* on the host. You can imagine the problems if the host-resident bytes were in *pageable memory*, rather than pinned memory. For instance:

```cpp
cudaMemcpy(d_arr, h_arr, bytes, cudaMemcpyHostToDevice);
  |
  DMA_COPY(dst_address=0x5678, src_address=0x1234, bytes=1000);
```

What if just after the DMA initiates the copy, the OS decided to move the page that holds `0x1234`? You'd end up reading garbage, or worse, corrupting memory.

To prevent these calamities, the host buffer *must be pinned* before a copy in either direction. The CUDA driver — running on the host[^driver-thread] — will do this for you by creating temporary, pinned staging buffers every time you make a copy. What really happens is this:

1. You call `cudaMemcpy` in the host &rarr; device direction.
2. The CUDA driver obtains a pinned staging buffer on the host.
3. The CUDA driver **copies your host buffer into the pinned staging buffer**.
4. The CUDA driver queues a DMA copy from the pinned buffer to the device.
5. The DMA engine performs the copy from pinned memory.

![cudaMemcpy from pageable memory, staged through a pinned buffer.](images/pageable-memcpy-staging.png)
{caption: A host-to-device cudaMemcpy from pageable memory.}

The device-to-host direction proceeds conversely, copying your device buffer into pinned memory. In short, there is an extra copy between pageable and pinned memory happening under the hood with every `cudaMemcpy`, and the CUDA driver does it for you.

> If the CUDA driver pins memory for me, why should I care?

The first reason is that, armed with this knowledge, you can avoid the extra copy by making pinned host allocations. Instead of an ordinary `malloc`, you simply use [`cudaHostAlloc`](https://docs.nvidia.com/cuda/cuda-runtime-api/cuda_runtime_api/group__CUDART__MEMORY.html#group__cudart__memory_1gab65da58f444e7230d3322b6126bb4902):

```diff
- int *h_arr = (int*)malloc(bytes);
+ int *h_arr;
+ cudaHostAlloc((void**)&h_arr, bytes, cudaHostAllocDefault);
```

`cudaHostAlloc` gives you host memory that is already pinned. `cudaMemcpy` no longer needs a temporary staging buffer.

The second reason is **asynchrony**. Imagine you want to use `cudaMemcpyAsync`, hoping to overlap the copy with other CPU work. Knowing no better, you use a plain `malloc`:

```cpp
// Reserve and set some (pageable!) host memory.
int *h_arr = (int*)malloc(bytes);
memset(h_arr, 0, bytes);

// Reserve some device memory.
int *d_arr;
cudaMalloc((int**)&d_arr, bytes);

cudaMemcpyAsync(d_arr, h_arr, bytes, cudaMemcpyHostToDevice, stream);  // host -> device
bar(); // do CPU work while we wait

foo<<<grid, block, 0, stream>>>(d_arr);  // do something on the GPU

cudaMemcpyAsync(h_arr, d_arr, bytes, cudaMemcpyDeviceToHost, stream);  // device -> host
bar();  // do CPU work while we wait

cudaStreamSynchronize(stream);  // wait for everything to finish
```

This code should:

1. Queue a copy from host to device.
   - While that completes, run `bar()` on host.
2. Queue the `foo` kernel on GPU.
3. Queue a copy from device back to host.
   - While those complete, run `bar()` again on host.

Asynchronous copies ought to return immediately, so that you can run `bar()` right away. But since you've naively used a pageable host buffer, the calling thread is burdened with staging it into pinned memory — thus, the copies are *not actually asynchronous*. The [CUDA docs](https://docs.nvidia.com/cuda/cuda-runtime-api/api-sync-behavior.html#api-sync-behavior) confess this:

::: indent
The API provides memcpy/memset functions in both synchronous and asynchronous forms, the latter having an 'Async' suffix. This is a misnomer as each function may exhibit synchronous or asynchronous behavior depending on the arguments passed to the function.
:::

Let's look at some traces to make this concrete.

### Pageable cudaMemcpyAsync

This is a trace[^profiling-setup] of the code directly above, which uses `malloc`:

![cudaMemcpyAsync nsys timeline using a pageable buffer.](images/pageable-async.png)
{caption: Overlapping CPU work with cudaMemcpyAsync on pageable memory (doesn't overlap).}

The memcpys are effectively blocking: in each case, `bar()` must wait until the entire memcpy is complete, since the calling thread is busy staging buffers into pinned memory[^staging-pipeline]. This sequence took 96ms.

### Pinned cudaMemcpyAsync

This is a trace of the same code, swapping `malloc` for `cudaHostAlloc`:

![cudaMemcpyAsync nsys timeline using a pinned buffer.](images/pinned-async.png)
{caption: Overlapping CPU work with cudaMemcpyAsync on pinned memory.}

Both calls are now fully asynchronous, since no staging is needed. This sequence took 78ms, about 20% faster.

## Pinned Memory: How to Get It Faster

> But how expensive is the pinned memory allocation itself?

Here is a zoomed out view of that second trace.

![Timeline of time spent in cudaHostAlloc.](images/pinned-alloc-time.png)
{caption: cudaMemcpyAsync with cudaHostAlloc, including allocation time.}

Problem: `cudaHostAlloc` is slow. In this toy example with a 256MB buffer, it took 50ms.

In real life, we might use a much larger buffer, and suballocate from that for the whole program[^rmm-behavior]. Here's a sense of initialization times at larger scales[^pinned-benchmarks]:

Pool size | cudaHostAlloc Time
-- | --
1 GiB | 0.49 s
2 GiB | 0.99 s
4 GiB | 2.0 s
8 GiB | 3.9 s
16 GiB | 7.9 s

Ok, so a few seconds. Do we care? If the application is hours long, probably not. But for real-time apps, or apps with autoscaling (paying this for hundreds of processes), this might really start to matter.

> So what is cudaHostAlloc actually doing?

`cudaHostAlloc` needs to return `n` bytes of pinned memory. That looks something like this[^cuda-caveat]:

1. Ask for a virtual address range of size `n`, via `malloc` or `mmap`.
2. Tell the OS to pin each page in the range, via [`pin_user_pages()`](https://docs.kernel.org/core-api/pin_user_pages.html).
3. Do some bookkeeping in the CUDA driver.

Step 2 is the expensive part. `pin_user_pages()` walks the virtual address range and triggers a page fault on each page, to back with physical page frames. We can peek into the [Linux source](https://elixir.bootlin.com/linux/v6.1.175/source/mm/gup.c#L3284-L3318) and walk down the stack trace:

```cpp
// pin_user_pages is called with FOLL_PIN, which eventually reaches __get_user_pages:
// https://elixir.bootlin.com/linux/v6.1.175/source/mm/gup.c#L1179-L1304
// This is a simplified snippet.

static long __get_user_pages(...)
   do {
      struct page *page;
      unsigned int foll_flags = gup_flags;
retry:
      page = follow_page_mask(vma, start, foll_flags, &ctx);
      if (!page) {
         ret = faultin_page(vma, start, &foll_flags, ...);
         // Handle errors on ret...
         goto retry;
      }
      pages[i] = page;
      start += page_increm * PAGE_SIZE;
      nr_pages -= page_increm;
   } while (nr_pages);
```

Basically, this is a loop that does a page table lookup for each page (`follow_page_mask`), and if it has no entry, tells the MMU to fault it in (`faultin_page`), and then looks it up again.

But why are we doing this? Typically, the memory from `malloc` or `mmap` is backed lazily via [demand paging](https://en.wikipedia.org/wiki/Demand_paging) — the OS only brings pages into memory when a process accesses them. Lazy backing is generally good for efficiency, but pinned memory — by definition — needs to be *physically pinned to a page frame*, so we must back it immediately.

![cudaHostAlloc: a crude timeline.](images/cudahostalloc-page-faults.png)
{caption: A crude timeline of cudaHostAlloc.}

Let's put each page fault at 1 μs, give or take. At 16GB of pinned memory, i.e. 4 million 4KB pages, we're looking at:

```
(1 microsecond) * (4 million pages) = 4 seconds
```

That is a significant chunk of the initialization time.

### Optimization 1: Parallel Page Faults

Fundamentally, there is no reason why we have to fault in the pages serially. We can pull the code being executed in `cudaHostAlloc` out of the driver/kernel and into user space. Then, we just parallelize the for-loop with threads[^numa]:

```cpp
// MMAP the region.
void* allocation =
   mmap(nullptr, bytes, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);

// Get the number of system pages (usually 4KB each) in the allocation.
const std::size_t page_size = static_cast<std::size_t>(sysconf(_SC_PAGESIZE));
auto const page_count = bytes / page_size;

// Make another pointer at the allocation, with indexes counted in bytes.
// Threads will use this to write a byte into each page.
auto* const base = static_cast<std::uint8_t volatile*>(allocation);
std::size_t next_page = 0;

std::vector<std::thread> workers;
workers.reserve(thread_count);

for (std::size_t i = 0; i < thread_count; ++i) {
   // Assign each thread a roughly equal set of pages.
   auto const pages_for_worker =
      page_count / thread_count + (i < page_count % thread_count ? 1 : 0);
   auto const first_page = next_page;
   next_page += pages_for_worker;
   workers.emplace_back([base, first_page, pages_for_worker, page_size]() {
      // Each thread simply writes one byte into each of its pages.
      for (std::size_t page = 0; page < pages_for_worker; ++page) {
         base[(first_page + page) * page_size] = 0;
      }
   });
}

for (auto& worker : workers) {
   worker.join();
}
```

Once the pages are faulted in, we can use [`cudaHostRegister`](https://docs.nvidia.com/cuda/archive/13.1.2/cuda-runtime-api/group__CUDART__MEMORY.html#group__CUDART__MEMORY_1ge8d5c17670f16ac4fc8fcb4181cb490c), which is like `cudaHostAlloc` in that it pins and registers the memory with CUDA, but accepts an existing host allocation:

```cpp
cudaHostRegister(allocation, bytes, cudaHostRegisterDefault)
```

### Optimization 2: Huge Pages

We can improve this further by using [huge pages](https://docs.kernel.org/admin-guide/mm/transhuge.html). Rather than asking for 4KB base pages, we request 2MB huge pages in the code above:

```diff
 // MMAP the region.
 void* allocation =
    mmap(nullptr, bytes, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
+ madvise(allocation, bytes, MADV_HUGEPAGE);

 // Get the number of system pages (usually 4KB each) in the allocation.
 const std::size_t page_size = static_cast<std::size_t>(sysconf(_SC_PAGESIZE));
```

Not only are we parallelizing the page faults, we've also decreased the number of page faults by 500-fold. For 16GB of pinned memory, this only requires 8,000 page faults (down from 4 million).

In the code, we can keep striding by the 4KB page size in the loop, since the first byte will fault in the entire huge page, and the other 511 writes along that page are just TLB hits. (Continuing to stride by 4KB also ensures the entire allocation is faulted in if it is not a clean multiple of 2MB.)

### Fixing a Performance Bubble

At this point, however, there is a subtlety with the code above that will cause some problems.

![Initialization time as a function of threads.](images/huge-page-thread-regression.png)
{caption: Parallel initialization time as a function of threads, for 16 GB of pinned memory.}

What's going on here? Why do huge pages + more threads cause slowdowns?

This requires some explanation, but here is a four sentence spoiler:

- Spinning up a thread stack and faulting a page contend on the same kernel lock.
- As a result, the main thread has to wait for in-flight page faults to finish before making a new thread, creating a bubble.
- Huge pages make this bubble worse, because in-flight page faults are ~500x longer.
- Linux's optimistic lock stealing makes the bubble *even* worse, because a thread can steal ahead and starve the main thread.

#### Problem 1: The MMAP Lock

The Linux kernel has a per-process reader-writer lock called the `mmap_lock`. This protects access to the process's `mm_struct`, the memory descriptor that contains all the information about the address space of the process. In particular:

- Page faults acquire the `mmap_lock` in *read* mode. Readers can run concurrently, and the lock ensures they can safely look up virtual memory addresses.
- Mapping changes like `mmap` acquire the `mmap_lock` in *write* mode. Writing is exclusive, and `mmap`, for instance, mutates the virtual memory address tree.

At a glance, our code *looks* fine — we do one `mmap` at the beginning, and then we spin off threads in a loop, each one faulting in its pages. Those faults can happen in parallel, since they share the `mmap_lock` in read mode.

But critically, **there is an implicit `mmap` when each thread is created**. In particular, `workers.emplace_back(...)` is invoking `pthread_create()`, which must [allocate](https://elixir.bootlin.com/glibc/2.17/source/nptl/pthread_create.c#L460) a new thread stack [with `mmap`](https://elixir.bootlin.com/glibc/2.17/source/nptl/allocatestack.c#L344-L495)! Since each thread starts faulting in its pages *as soon as it is launched*, the main thread must wait for that fault to finish before it can take the `mmap_lock` (exclusively) and launch the next thread:

![The pre-touch loop bubble caused by the mmap_lock.](images/mmap-lock-bubble-ungated.png)

This gives us the staircase above, where the main thread is waiting to spin up thread n+1 while thread n finishes its page fault. This is not a big deal when a page fault is ~1 μs, but with huge pages, it is 500x worse.[^mmap-lock]

#### Problem 2: Optimistic Lock Stealing

The diagram above is actually an idealized case — the main thread swoops in and launches a new thread in between page faults. The reality is worse because of **lock stealing**.

When a writer (main thread) arrives while readers are holding the lock, it goes to sleep in a wait queue. Any *additional* readers arriving while the lock is held get queued behind it. Eventually, the active readers finish, and the last one wakes up the main thread.

However, waking a sleeping thread takes time to switch it back onto the CPU. Normally, forcing all other threads to sit idle during this wakeup would waste throughput. So the very smart Linux developers added [**optimistic lock stealing for readers**](https://elixir.bootlin.com/linux/v6.1.175/source/kernel/locking/rwsem.c#L1020-L1039). When the active reader count drops to zero (the lock is free), an already-running thread can grab the lock *immediately* instead of waiting for the sleeping main thread to wake up.

In our case, the last worker to finish a fault is already running on a CPU, and easily beats the main thread to the lock and steals it back. Worse still, since the main thread is at the front of the wait queue, all the other reader threads are stuck sleeping behind main; the parallelism collapses to a single thread, stealing the lock over and over.

Fortunately, the very smart Linux developers also added a fairness mechanism, called a handoff. Linux gives the sleeping writer a [timeout](https://elixir.bootlin.com/linux/v6.1.175/source/kernel/locking/rwsem.c#L357-L362) (set to ~4 ms). Once the main thread has waited that long without getting the lock, it flips a [handoff flag](https://elixir.bootlin.com/linux/v6.1.175/source/kernel/locking/rwsem.c#L644) that disables lock stealing. Under this flag, the lock-holding worker can't steal the lock anymore, and the main thread can finally take the lock and spawn the next thread.

So the timeline looks more like this. The reader thread keeps stealing the lock and faulting pages until the handoff point, after which the main thread can launch the next thread, and the cycle repeats.

![The pre-touch loop bubble with reader lock stealing.](images/mmap-lock-bubble-stealing.png)

#### Adding a Gate

The fix for this is quite simple. All we need to do is ensure the main thread has launched all threads before starting the pre-touch loop, using a condition variable:

```diff
  std::vector<std::thread> workers;
  workers.reserve(thread_count);
+ std::atomic<bool> start_workers{false};

  for (std::size_t i = 0; i < thread_count; ++i) {
     // Assign each thread a roughly equal set of pages.
     auto const pages_for_worker =
        page_count / thread_count + (i < page_count % thread_count ? 1 : 0);
     auto const first_page = next_page;
     next_page += pages_for_worker;
-    workers.emplace_back([base, first_page, pages_for_worker, page_size]() {
+    workers.emplace_back([base, first_page, pages_for_worker, page_size, &start_workers]() {
+       // Wait until all threads are spawned so stack mmap doesn't contend with faults.
+       start_workers.wait(false);
        // Each thread simply writes one byte into each of its pages.
        for (std::size_t page = 0; page < pages_for_worker; ++page) {
           base[(first_page + page) * page_size] = 0;
        }
     });
  }

+ start_workers.store(true);
+ start_workers.notify_all();
  for (auto& worker : workers) {
     worker.join();
  }
```

...and logically, we've removed the bubble:

![The pre-touch loop with a start gate.](images/mmap-lock-bubble-gated.png)

This is reflected if we rerun our benchmarks:

![Initialization time as a function of threads, with the bubble fixed.](images/huge-page-ungated-vs-gated.png)
{caption: Parallel initialization time as a function of threads, for 16 GB of pinned memory, before and after the fix.}

We eliminated the regression at higher huge-page thread counts, and now we have a flat line.

But is the flat line at ~1.55s "correct" for 16GB of pinned memory? This number actually checks out with some more napkin math:

- From [benchmarks](https://github.com/NVIDIA/cudf/pull/23457#discussion_r3716116898), `cudaHostRegister` on 16GB takes around ~0.30s, leaving ~1.25s for the page-faulting phase.
- Zeroing 16GB of RAM is bandwidth bound: `16GB / 1.25 s = 12.8 GB/s`. This is roughly tapping out peak write memory bandwidth of the vCPU slice of the g6.4xlarge that we are running on[^g6-mem-bandwidth].

Huge pages hit the peak bandwidth much earlier than using base pages, but both converge to the same ~1.55s floor at 16 threads.

### Results

Putting the two optimizations together, with care to avoid `mmap_lock` contention, we achieve some pretty significant speedups, capping out at peak memory bandwidth:

![Overall pinned memory initialization performance improvements.](images/pinned-pool-results.png)

Closing thought: is the CUDA driver "wrong" to forgo these performance improvements? Probably not — most people do not want CUDA APIs to implicitly spawn a thread pool behind the scenes, especially given the subtleties (e.g. NUMA). But if you have a thread pool on hand, this pattern of pulling code out of the CUDA driver and into your application for more concurrency control can be a good idea for performance.

[^pinned-vs-page-locked]: There is a related notion called 'page-locked' (see [mlock](https://man7.org/linux/man-pages/man2/mlock.2.html)), where the OS guarantees that the page is resident in a page frame, but can still move the page around. If your page is page-locked but not pinned, you might still pay for a '[soft page fault](https://lwn.net/Articles/600502/)', where a page that was migrated elsewhere in memory must be found and remembered. Pinning is a stronger notion where the page is actually fixed in place. The [CUDA docs](https://docs.nvidia.com/cuda/cuda-programming-guide/02-basics/understanding-memory.html#page-locked-host-memory) use 'page-locked' and 'pinned' interchangeably; for our purposes, they really mean 'pinned'.

[^iommu]: In some cases an [IOMMU](https://en.wikipedia.org/wiki/Input%E2%80%93output_memory_management_unit), a separate component living on the chipset, interposes between the DMA engine and host memory, mapping device-visible virtual addresses (called IOVAs) to physical addresses on the host. Regardless, the DMA still needs stable physical host addresses underneath that mapping.

[^driver-thread]: More specifically, CUDA driver code (`libcudart.so`) typically runs inline on the calling thread.

[^profiling-setup]: Profiled with [nsys](https://developer.nvidia.com/nsight-systems). I implemented foo() and bar() as busy loops lasting ~50ms and ~12ms respectively, and ran this on a 256MB buffer. I added [NVTX ranges](https://archive.docs.nvidia.com/nsight-visual-studio-edition/2020.1/nvtx/index.html) around the calls to bar().

[^staging-pipeline]: One might wonder why `bar()` has to wait for the *entire* memcpy: can't it run once the thread is done copying to pinned memory, and at least overlap with the DMA from pinned to device? Internally, `HtoD` isn't actually *one* pinned copy followed by *one* DMA: it is done in chunks, using two buffers. This enables pipelining, where the calling thread fills one buffer and the DMA engine drains the other (see Nicholas Wilt's [CUDA handbook](https://www.cudahandbook.com/book/ch6/asynchronous-memcpy) for a visual). Hence `bar()` must wait until the calling thread has staged the very last chunk.

[^rmm-behavior]: This is what [RMM](https://github.com/rapidsai/rmm)'s pinned memory resource does, which is used by cuDF.

[^pinned-benchmarks]: Measured on a [g6.4xlarge](https://aws.amazon.com/ec2/instance-types/g6/).

[^cuda-caveat]: This is a best-effort explanation, since the CUDA user mode driver is not open source.

[^numa]: Note that this requires some thought on multi-NUMA machines. If the threads run on different NUMA nodes, you might end up with pinned memory scattered across NUMA nodes. This requires some care in the application to make sure the GPU devices on a NUMA node access the memory on that node; otherwise, you might get poor performance.

[^mmap-lock]: Contention caused by the coarse `mmap_lock` is not a new discovery. It is extensively documented in, e.g., ["The ongoing search for mmap_lock scalability"](https://lwn.net/Articles/893906/). Newer versions of Linux (6.4+) actually improve upon this using finer-grained per-VMA locks, e.g., see ["Concurrent page-fault handling with per-VMA locks"](https://lwn.net/Articles/906852/).

[^g6-mem-bandwidth]: This is very hand-wavey, but: a full [g6.48xlarge](https://docs.aws.amazon.com/ec2/latest/instancetypes/ac.html) has 192 vCPUs across 2 AMD EPYC 7R13 sockets, putting it at ~410 GB/s peak bandwidth. g6.4xlarge is 1/12th as beefy, so it sits around ~34 GB/s bandwidth. On AMD EPYC the peak write bandwidth per die is roughly [half the read bandwidth](https://www.amd.com/content/dam/amd/en/documents/products/epyc/63841-amd-epyc-9004-tg-aws.pdf), so we're looking at 17 GB/s peak write bandwidth. That isn't ~12.8 GB/s, but if we assume we're hitting ~80% of the theoretical peak because of ye olde overheads, then we're right in the ballpark.
