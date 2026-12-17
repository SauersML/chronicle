- An open looks for missing saved records before it cuts a torn tail off
  `records.log`. Where `state.bin` names a record that the log lacks, it
  refuses as before, but no longer cuts off what is left of it first. It says
  how many records are missing on which branch, as far as `branches.bin` knows,
  and how to copy a store that is in use. Where only `branches.bin` names one,
  it opens as before, and `recovery().missing` now says so. Until now that was
  only a warning that Node doesn't show. What was left of the records is kept
  in a file beside the log. The README says how to open a refused store with
  what its log still holds.
