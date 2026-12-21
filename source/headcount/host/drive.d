/**
 * Driving a host from the server's event loop.
 *
 * The host holds no thread of its own. Here it is given the server's: a timer makes its passes, and a task
 * waits for turns in progress to leave something in its mailbox, so that an agent's tool call is answered when
 * it is made and not at the next pass.
 */
module headcount.host.drive;

import core.time : Duration, msecs;

import vibe.core.core : runTask, setTimer;
import vibe.core.sync : createSharedManualEvent, ManualEvent;

import headcount.host : HostLoop;

/// How often a host makes a pass.
enum PASS_EVERY = 1500.msecs;

private final class Bell
{
    shared(ManualEvent) rung;

    this()
    {
        rung = createSharedManualEvent();
    }
}

/// Start a host and keep it going on this thread's event loop. `log` is told of what a pass could not do.
void drive(HostLoop host, void delegate(string) nothrow log, Duration every = PASS_EVERY)
{
    host.start();
    if (auto mail = host.mail)
    {
        auto bell = new Bell;
        // Rung from a turn's thread; the event wakes the task below on this one.
        mail.wake = () nothrow { bell.rung.emit(); };
        runTask(() nothrow {
            for (;;)
            {
                const heard = bell.rung.emitCount;
                try host.attend();
                catch (Exception e) log("[host] could not do what a turn asked: " ~ e.msg);
                try bell.rung.wait(heard);
                catch (Exception) return;
            }
        });
    }
    setTimer(every, () nothrow {
        try host.tick();
        catch (Exception e) log("[host] pass failed: " ~ e.msg);
    }, true);
}
