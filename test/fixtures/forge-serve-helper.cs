using System;
using System.Collections.Generic;
using System.IO;
using System.Web.Script.Serialization;

internal static class ForgeServeHelper
{
    private static int Main(string[] args)
    {
        if (args.Length != 1 || args[0] != "client") return 2;
        var frame = Console.ReadLine();
        if (frame == null) return 2;
        File.AppendAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "requests.ndjson"), frame + "\n");

        var json = new JavaScriptSerializer();
        var request = json.Deserialize<Dictionary<string, object>>(frame);
        if ((int)request["version"] != 1 || !Equals(request["method"], "readPull")) return 2;
        var parameters = (Dictionary<string, object>)request["params"];
        if (!Equals(parameters["installationRef"], "fixture:verified") || !Equals(parameters["repositoryId"], "42")
            || !Equals(parameters["pullNumber"], "7") || !Equals(parameters["generation"], 1)) return 2;
        var result = new Dictionary<string, object> {
            { "number", 7 }, { "merged", true }, { "merged_at", "2026-01-01T00:00:00Z" },
            { "merge_commit_sha", new String('b', 40) }, { "head", new { sha = new String('a', 40) } },
            { "base", new { @ref = "main", repo = new { id = 42 } } },
        };
        Console.Out.Write(json.Serialize(new { version = 1, id = request["id"], ok = true,
            result = new { status = 200, body = result } }) + "\n");
        return 0;
    }
}
