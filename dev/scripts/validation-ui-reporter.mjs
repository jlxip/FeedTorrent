import { relative, resolve } from 'node:path';
import { recordTest } from './validation-results.mjs';

function testId(test) {
  const file = relative(resolve('dev/tests'), test.location.file);
  const [, project, , ...titles] = test.titlePath();
  return `ui:[${project}] › ${file} › ${titles.join(' › ')}`;
}

export default class ValidationReporter {
  onTestBegin(test) {
    recordTest(testId(test), false, 0);
  }

  onTestEnd(test, result) {
    if (result.status === 'skipped') return;
    recordTest(
      testId(test),
      test.expectedStatus === 'passed' && result.status === 'passed' && result.retry === 0,
      result.duration / 1000,
    );
  }
}
