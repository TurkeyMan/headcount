/// Command-line entry point.
module app;

import std.stdio : writeln, stderr;

import headcount.company.context : defaultCompany;
import headcount.db : DB;

int main(string[] args)
{
    auto command = args.length > 1 ? args[1] : "help";
    switch (command)
    {
    case "init":
        // Create or migrate the company database.
        auto company = defaultCompany();
        auto db = new DB(company);
        db.close();
        writeln("Database ready at ", company.dbPath);
        return 0;
    case "help", "--help", "-h":
        writeln("usage: headcount <command>\n\n  init    create or migrate the company database (HARNESS_HOME)");
        return 0;
    default:
        stderr.writeln("Unknown command: ", command);
        return 2;
    }
}
