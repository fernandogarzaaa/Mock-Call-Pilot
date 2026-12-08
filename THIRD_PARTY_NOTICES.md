# Third-party notices

The agency interviewer (docs/designs/agency-interviewer.md) adapts design and code
patterns from three open-source projects. This file keeps their license notices with
the code, as their licenses require.

## Aural (MIT)

Source: https://github.com/1146345502/aural-oss
Adapted: the interviewer prompt design (scripted questions in order, one question at a
time, hard follow-up budget per question) in src/interviewer/prompt.ts, from
src/lib/ai/prompts/interviewer.ts; the weighted overall score approach in
src/interviewer/score.ts, after src/lib/session-score.ts.

MIT License

Copyright (c) 2025 Aural

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## DeepInterview (Apache-2.0)

Source: https://github.com/ngoanpv/DeepInterview
Adapted: the prep/live/post split and precomputed question plan; the PlannedQuestion
and RubricItem shapes behind the definition format in src/interviewer/definition.ts
(packages/shared/src/question.ts); the per-competency ScoreCard shape with coverage in
src/interviewer/score.ts (packages/shared/src/score.ts).

Licensed under the Apache License, Version 2.0. You may obtain a copy of the License at
http://www.apache.org/licenses/LICENSE-2.0. Unless required by applicable law or agreed
to in writing, software distributed under the License is distributed on an "AS IS"
BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the
License for the specific language governing permissions and limitations under the
License.

## AutoView (MIT)

Source: https://github.com/lulululu-debug/AutoView
Adapted: the synthetic-candidate evaluation method from EVALUATION.md (strong, mid and
weak personas must separate before scoring is trusted), in the design doc and
src/interviewer/score.test.ts.

MIT License

Copyright (c) 2026 Joy

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
