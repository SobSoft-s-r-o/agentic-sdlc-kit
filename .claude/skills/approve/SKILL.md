---
name: approve
description: "Owner command: approve the result a task is waiting on, such as its design or its plan. Name the task with /approve 11."
disable-model-invocation: true
argument-hint: "[issue]"
---
/approve $ARGUMENTS

The owner approves the result the task published and is waiting on. `/approve 11` names task 11; without a number the task of this session is meant.

The sdlc prompt hook has already recorded this owner decision, or said in its context line why not. Report that line to the owner. Do not record the decision again yourself.
