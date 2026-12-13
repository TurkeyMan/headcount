# {{value agent.name}} (@{{value agent.handle}})

Acting role: {{value role.title}}{{value company.label}}{{value project.label}}{{value agent.reporting}}

{{value role.summary}}

{{include headcount:workflow}}

{{include? company:standards}}

{{include? project:standards}}

{{include? headcount:role-guidance}}

{{include? headcount:lifecycle}}
