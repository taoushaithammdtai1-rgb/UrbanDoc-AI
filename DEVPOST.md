# UrbanDoc AI — #BuildHybridAI 2026

**Platform:** Web / Chrome

**Elevator pitch**

Turn planning regulations and zoning maps into answers you can trace back to the source.

**Project description**

Urban planners and small planning teams often have to move between regulations, maps, and annexes to answer a single question. UrbanDoc AI brings those resources into a project workspace. Import PDFs and GeoJSON together, ask a question, verify the cited page, inspect the relevant zone, and save a sourced note.

UrbanDoc uses Firebase AI Logic to run short structured extraction tasks with an on-device option in compatible Chrome environments. Its hybrid mode prefers on-device inference and can fall back to Cloud when the local model is unavailable. Document questions and longer analyses use Cloud inference when the user enables it for that project. The lab displays the actual inference source for each run.

**Links to add before submitting**

- Public GitHub or GitLab repository
- Public YouTube demonstration, under three minutes
- Hosted demo URL, if available

## Video script (target 2:30)

- 0:00–0:20 — “A planning question usually starts in one document and ends in a map. UrbanDoc AI keeps the evidence together.”
- 0:20–1:10 — Open Vitré, import a PDF and a GeoJSON, then ask about the general height limit in UEB. Open the citation and highlight page 28.
- 1:10–1:35 — Display UEB on the map and save a sourced note. Open the note in the project overview.
- 1:35–2:20 — Open the lab. Record the actual local result and the hybrid fallback result. Keep the source indicator visible. Film only successful modes actually observed.
- 2:20–2:35 — “The repository includes setup steps and public sample sources so judges can reproduce the workflow.”
