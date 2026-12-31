# Pi pstack adapter

Runs Cursor's official pstack plugin inside Pi from an unmodified upstream checkout. These terms name the host-side pieces the adapter maps upstream pstack concepts onto.

## Language

**Question provider**:
A Pi extension that registers a callable tool letting a workflow ask the user structured multiple-choice questions.
_Avoid_: ask tool, question extension

**structured-question**:
The capability that lets a session ask you structured multiple-choice questions. Either `pi-ask-user` (tool `ask_user`) or `@juicesharp/rpiv-ask-user-question` (tool `ask_user_question`) provides it. Inside T3 Code, a session with no usable question tool asks in the agent's reply instead.
_Avoid_: question capability

**Host mapping**:
The generated table, linked from every wrapper, that tells the model what to do instead of a Cursor-only tool, path, or model slug.
_Avoid_: mapping table, conversion table
