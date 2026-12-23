/**
 * How a turn's thread reaches the host.
 *
 * The company's database belongs to one thread, the host's. A turn runs on a thread of its own, and what it
 * needs of the company (an answer to a tool call, leave to write somewhere) it asks for here: the job is left
 * in the mailbox and the host runs it when it next empties the box. So nothing of the company is ever touched
 * from two threads, and no lock is held across a tool.
 */
module headcount.host.mailbox;

import core.sync.condition : Condition;
import core.sync.mutex : Mutex;
import core.time : Duration;

final class Mailbox
{
    private Mutex lock;
    private Condition arrived;
    private void delegate()[] jobs;
    private bool closed;

    /// Called on the sender's thread when something is left, so that a host waiting elsewhere can be woken.
    void delegate() nothrow wake;

    this()
    {
        lock = new Mutex;
        arrived = new Condition(lock);
    }

    /// Leave a job for the host and carry on. False when the box is closed and the job will never run.
    bool send(void delegate() job)
    {
        synchronized (lock)
        {
            if (closed) return false;
            jobs ~= job;
            arrived.notifyAll();
        }
        if (wake !is null) wake();
        return true;
    }

    /// The same, for a job that answers with something.
    T get(T)(scope T delegate() job)
    {
        import std.traits : Unqual;

        Unqual!T[1] answer;
        ask({ answer[0] = cast(Unqual!T) job(); });
        return cast(T) answer[0];
    }

    /// Leave a job for the host and wait for it. What it throws is thrown here. Throws when the box is closed.
    void ask(scope void delegate() job)
    {
        bool done;
        Exception failed;
        // The job is run before `ask` returns, or never: the box waits for it or drops it when it closes.
        void delegate() wrapped = () @trusted {
            try job();
            catch (Exception e) failed = e;
            synchronized (lock)
            {
                done = true;
                arrived.notifyAll();
            }
        };
        if (!send(wrapped)) throw new Exception("The host has stopped");
        synchronized (lock)
            while (!done)
            {
                if (closed) throw new Exception("The host has stopped");
                arrived.wait();
            }
        if (failed !is null) throw failed;
    }

    /// Run what has been left. To be called on the host's thread. Returns how many jobs ran.
    size_t drain()
    {
        size_t ran;
        for (;;)
        {
            void delegate() job;
            synchronized (lock)
            {
                if (!jobs.length) return ran;
                job = jobs[0];
                jobs = jobs[1 .. $];
            }
            job();
            ++ran;
        }
    }

    /// Wait until something has been left, or for so long. False when the time ran out.
    bool wait(Duration atMost)
    {
        synchronized (lock) return jobs.length || arrived.wait(atMost) || jobs.length;
    }

    /// Stop taking jobs: whoever is waiting for one is told the host has stopped.
    void close()
    {
        synchronized (lock)
        {
            closed = true;
            jobs = null;
            arrived.notifyAll();
        }
    }
}

unittest
{
    import core.thread : Thread;
    import core.time : seconds;

    auto box = new Mailbox;
    int total;
    string said, refused;
    auto asker = new Thread({
        box.ask({ total += 2; });
        box.send({ total += 3; });
        try box.ask({ throw new Exception("No."); });
        catch (Exception e) said = e.msg;
        // The host stops while this one waits.
        try box.ask({ total += 100; });
        catch (Exception e) refused = e.msg;
    });
    asker.start();
    // Three jobs run on this thread as they arrive; the fourth is left, and the box is closed under it.
    size_t ran;
    while (ran < 3)
    {
        assert(box.wait(10.seconds));
        ran += box.drain();
    }
    assert(box.wait(10.seconds));
    box.close();
    asker.join();
    assert(total == 5 && said == "No." && refused == "The host has stopped" && !box.send({}) && box.drain() == 0);
}
