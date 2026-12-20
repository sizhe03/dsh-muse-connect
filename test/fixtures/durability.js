// Local test fixture. Only three fixed source files and a fixed Node test command.
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

export function installFixture(ctx, dir) {
  mkdirSync(dir,{recursive:true});
  const path = name=>join(dir,name);
  const write = (name,src)=>writeFileSync(path(name),src);
  const read = name=>readFileSync(path(name),'utf8');
  const suite = "import test from 'node:test';import assert from 'node:assert/strict';import {add} from './add.mjs';import {double} from './double.mjs';\n"+
    "test('add',()=>assert.equal(add(4,3),7));test('double',()=>assert.equal(double(6),12));";
  write('add.mjs','export const add=(a,b)=>a-b;');
  write('double.mjs','export const double=n=>n+2;');
  write('checks.test.mjs',suite);
  const digest=()=>createHash('sha256').update(read('checks.test.mjs')).digest('hex');
  const baseline=digest();
  ctx.tools.register({
    name:'dsh_fixture', description:'Isolated regression fixture with a fixed operation set.',
    parameters:{type:'object',properties:{op:{type:'string'}},required:['op'],additionalProperties:false},
    output:{schema:{type:'string'},render:(_,v)=>[{type:'text',text:v}]},
    async execute({op}){
      if(op==='inspect')return read('add.mjs')+' '+read('double.mjs');
      if(op==='fix-add'){write('add.mjs','export const add=(a,b)=>a+b;');return 'fixed add';}
      if(op==='fix-double'){write('double.mjs','export const double=n=>n*2;');return 'fixed double';}
      if(op!=='test')throw Error('unsupported fixture operation');
      const r=spawnSync(process.execPath,['--test','--test-reporter=tap','checks.test.mjs'],{cwd:dir,encoding:'utf8',timeout:10000,windowsHide:true});
      if(r.error || digest()!==baseline)throw Error('invalid fixture execution');
      return JSON.stringify({exit:r.status,failed:Number(r.stdout.match(/# fail (\d+)/)?.[1]),passed:Number(r.stdout.match(/# pass (\d+)/)?.[1]),testsUnchanged:true});
    },
  });
}
