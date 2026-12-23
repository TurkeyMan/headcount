/**
 * Work done beside the server's thread.
 *
 * A job runs on a thread kept for such work, and the thread is used again: starting one for each job would leave its
 * handles open until the garbage collector next runs, which is seldom, and the collector is not told of them.
 */
module headcount.background;

import core.sync.condition : Condition;
import core.sync.mutex : Mutex;
import core.thread : Thread;

import headcount.busy : noteBeside, Work;

private __gshared Mutex lock;
private __gshared Condition arrived;
private __gshared void delegate()[] jobs;
private __gshared size_t idle, threads;

shared static this()
{
    lock = new Mutex;
    arrived = new Condition(lock);
}

/**
 * Run a job on another thread, at once: when every thread kept is busy there is one more. The job says for itself
 * what became of it; what it throws is dropped. A job in progress does not keep the process from ending.
 */
void background(void delegate() job)
{
    synchronized (lock)
    {
        jobs ~= job;
        if (idle >= jobs.length) return arrived.notify();
        ++threads;
    }
    auto thread = new Thread(&work);
    thread.isDaemon = true;
    thread.start();
}

private void work()
{
    for (;;)
    {
        void delegate() job;
        synchronized (lock)
        {
            ++idle;
            while (!jobs.length) arrived.wait();
            --idle;
            job = jobs[0];
            jobs = jobs[1 .. $];
        }
        const work = Work.begin;
        try job();
        catch (Throwable) {}
        noteBeside(work);
    }
}

unittest
{
    import core.sync.semaphore : Semaphore;
    import core.time : msecs, seconds;

    // Jobs that wait for one another run side by side.
    auto first = new Semaphore, second = new Semaphore, done = new Semaphore;
    background({ first.notify(); second.wait(); done.notify(); });
    background({ first.wait(); second.notify(); done.notify(); });
    assert(done.wait(10.seconds) && done.wait(10.seconds));
    // Threads are used again, also by what comes after a job that failed.
    background({ throw new Exception("No."); });
    Thread.sleep(50.msecs);
    const before = threads;
    foreach (i; 0 .. 20)
    {
        background({ done.notify(); });
        assert(done.wait(10.seconds));
        Thread.sleep(2.msecs);
    }
    assert(threads <= before + 2);
}
