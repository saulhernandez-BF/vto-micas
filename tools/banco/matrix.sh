#!/bin/bash
# matrix.sh <tag> <perfil> <puerto> <root>
T=$1; P=$2; export PORT=$3 ROOT=$4
PH=r2,r3,r5,a2,x3,r4,x4
node run.mjs $T $P $PH normal quieta 5
node run.mjs $T $P $PH normal,tenue,oscura,calida,contraluz,cenital,lateral,fluorescente base,mano 5
echo FIN > res/$T/FIN
