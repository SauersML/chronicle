- `getStateAtRecord(stateId, recordId)` reads the value a state had right
  after one change, named by the `id` of its record. It starts at that record,
  so an old value reads as quickly as a new one, and one whose newer records
  are damaged still reads. `getStateAt` walks to it from the newest record.
