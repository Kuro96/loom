export function resultIncomplete(work) {
  return work.status === 'failed' && work.result?.reason === 'result-incomplete' ||
    work.status === 'review' && (work.result.review?.source === 'native-report' ||
      work.outputs.some(output => output.required && !Object.hasOwn(work.result.outputs, output.name)));
}

export function canCompleteResult(work) {
  return resultIncomplete(work) && !work.investigation && !work.checks.some(check => check.kind === 'command') &&
    !work.outputs.some(output => output.evidence);
}