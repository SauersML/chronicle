set -u
T=$RUNNER_TEMP; P=$GITHUB_WORKSPACE/probe; n() { node "$P/$1.mjs" "${@:2}" 2>$T/err || { echo "RESULT PHASE-FAILED $*"; tail -15 $T/err; }; }
n write inst $T/fresh | grep -v "RESULT slots"
for w in "" window; do
  l="1${w:+w}"; d=$T/up$w; cp -r $T/fresh $d
  n step inst $d "$l.0 installed build" a $w; n step head $d "$l.1 #511 after it" b $w; n step inst $d "$l.2 back on the installed build" c $w
  n step head $d "$l.3 #511 again" d $w; n step inst $d "$l.4 back once more" e $w
  n moves inst $d "$l.5 the installed build after #511"
  l="3${w:+w}"; d=$T/clear$w; cp -r $T/fresh $d
  n step inst $d "$l.0 installed build" a $w
  node $P/clear-kvunified-receipts.mjs $GITHUB_WORKSPACE/b/inst $d --apply $d.json | grep -E "to clear|left on" | sed "s/^/RESULT $l.1 clearing script: /"
  node -e 'const f=process.argv[1],v=JSON.parse(fs.readFileSync(f)),l=JSON.parse(fs.readFileSync(process.argv[2]));for(const k in v){v[k].receipt=process.argv[3];v[k].seq=null}fs.writeFileSync(f,JSON.stringify(v))' $d.view.json $d.json "$(node -e 'import(process.argv[1]+"/lib.mjs").then(({sha})=>process.stdout.write(sha({head:null,leaves:[],cache:null,wire:null})))' $P)"
  n step main $d "$l.2 a release without #511" b $w; n step inst $d "$l.3 back on the installed build" c $w; n step head $d "$l.4 #511 after that" d $w
done
