#!/bin/bash
# matrix2.sh <tag> <perfil> <puerto> <root> [query]  — sólo en mano (+ referencias)
T=$1; P=$2; export PORT=$3 ROOT=$4; Q=$5
PH=r2,r3,r5,a2,x3,r4,x4
node run.mjs $T $P $PH normal quieta 5 "$Q"
node run.mjs $T $P $PH normal,tenue,oscura,calida,contraluz,cenital,lateral,fluorescente mano 5 "$Q"
echo FIN > res/$T/FIN
