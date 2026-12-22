import { test } from "node:test";
import assert from "node:assert/strict";
import { estimateRequestBudget } from "./request-budget.js";

test("budget includes system, messages, tools, output, safety and calibration", () => {
  const base={windowTokens:10000,outputReserveTokens:1000,system:"你好",messages:[{role:"user",content:"hello"}]};
  const plain=estimateRequestBudget(base);
  const larger=estimateRequestBudget({...base,tools:[{name:"search",schema:{type:"object"}}],calibrationFactor:1.5});
  assert.ok(larger.inputTokens>plain.inputTokens);
  assert.equal(plain.safetyMarginTokens,1000);
  assert.equal(plain.totalTokens,plain.inputTokens+2000);
  assert.equal(plain.fits,true);
  assert.equal(estimateRequestBudget({...base,outputReserveTokens:10000}).fits,false);
  assert.throws(()=>estimateRequestBudget({...base,calibrationFactor:0.9}),/calibration/);
});

test("image budget excludes base64 size and fails closed without an estimator", () => {
  const build=(data:string)=>({windowTokens:10000,outputReserveTokens:500,system:"",messages:[{role:"user",content:[{type:"image",source:{type:"base64",data}}]}]});
  const unknown=estimateRequestBudget(build("a"));
  assert.equal(unknown.unknownImageCount,1);assert.equal(unknown.fits,false);
  const short=estimateRequestBudget({...build("a"),estimateImageTokens:()=>300});
  const long=estimateRequestBudget({...build("a".repeat(100000)),estimateImageTokens:()=>300});
  assert.equal(short.inputTokens,long.inputTokens);assert.equal(long.imageTokens,300);assert.equal(long.fits,true);
  assert.throws(()=>estimateRequestBudget({...build("a"),estimateImageTokens:()=>0}),/image/);
});
