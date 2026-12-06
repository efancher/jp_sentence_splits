import type { JudgeCase } from './productionJudge';

/**
 * Calibration suite for the production judge: learner answers with the verdicts a
 * careful native-level reviewer would accept. Re-run `npm run eval:production-judge`
 * after ANY prompt or model change; a judge that calls correct Japanese wrong sinks
 * the feature, so `falseRejected` must stay at zero before shipping a model.
 * `allowed` is a set on purpose: borderline answers accept two verdicts.
 */
const polite = 'polite (です/ます)';
const casual = 'casual, talking to a friend';

export const JUDGE_CASES: JudgeCase[] = [
  // --- correct (should be fine) ---
  { id: 'ok-01', category: 'correct', english: 'I ate breakfast.', reference: '朝ご飯を食べました。', answer: '朝ご飯を食べました。', allowed: ['fine'] },
  { id: 'ok-02', category: 'correct', english: 'I went to the supermarket yesterday.', reference: '昨日スーパーに行きました。', answer: '昨日スーパーに行きました。', allowed: ['fine'] },
  { id: 'ok-03', category: 'correct', english: 'It is raining today.', reference: '今日は雨が降っています。', answer: '今日は雨が降っています。', allowed: ['fine'] },
  { id: 'ok-04', category: 'correct', english: 'I want to drink some water.', reference: '水が飲みたいです。', answer: '水が飲みたいです。', allowed: ['fine'] },
  { id: 'ok-05', category: 'correct', english: 'My sister reads books every day.', reference: '姉は毎日本を読みます。', answer: '姉は毎日本を読みます。', allowed: ['fine'] },
  { id: 'ok-06', category: 'correct', english: 'Please wait a moment.', reference: '少し待ってください。', answer: '少し待ってください。', allowed: ['fine'] },
  { id: 'ok-07', category: 'correct', english: 'This movie was very interesting.', reference: 'この映画はとても面白かったです。', answer: 'この映画はとても面白かったです。', allowed: ['fine'] },
  { id: 'ok-08', category: 'correct', english: 'I have not eaten lunch yet.', reference: 'まだ昼ご飯を食べていません。', answer: 'まだ昼ご飯を食べていません。', allowed: ['fine'] },
  { id: 'ok-09', category: 'correct', english: 'Where is the station?', reference: '駅はどこですか。', answer: '駅はどこですか。', allowed: ['fine'] },
  { id: 'ok-10', category: 'correct', english: 'I came to Japan three years ago.', reference: '三年前に日本に来ました。', answer: '三年前に日本に来ました。', allowed: ['fine'] },

  // --- valid alternatives (different words/order/construction, still right) ---
  { id: 'alt-01', category: 'alternative', english: 'I went to the supermarket yesterday.', reference: '昨日スーパーに行きました。', answer: 'スーパーマーケットへ昨日行きました。', allowed: ['fine', 'valid_different_nuance'], note: 'へ for に, reordered, longer word' },
  { id: 'alt-02', category: 'alternative', english: 'I want to drink some water.', reference: '水が飲みたいです。', answer: '水を飲みたいです。', allowed: ['fine'], note: 'を with たい is standard' },
  { id: 'alt-03', category: 'alternative', english: 'It is raining today.', reference: '今日は雨が降っています。', answer: '今日は雨です。', allowed: ['fine', 'valid_different_nuance'], note: 'terser but natural' },
  { id: 'alt-04', category: 'alternative', english: 'I ate breakfast.', reference: '朝ご飯を食べました。', answer: '朝ごはんを食べた。', allowed: ['fine', 'valid_different_nuance'], context: { register: polite }, note: 'plain form; acceptable, register differs from the reference' },
  { id: 'alt-05', category: 'alternative', english: 'I came to Japan three years ago.', reference: '三年前に日本に来ました。', answer: '日本に来て三年になります。', allowed: ['valid_different_nuance', 'fine'], note: '"it has been three years since I came" — shifts to duration' },
  { id: 'alt-06', category: 'alternative', english: 'Please wait a moment.', reference: '少し待ってください。', answer: 'ちょっと待ってくださいませんか。', allowed: ['fine', 'valid_different_nuance'], note: 'softer request' },
  { id: 'alt-07', category: 'alternative', english: 'I am tired.', reference: '疲れました。', answer: '私は疲れています。', allowed: ['fine', 'valid_different_nuance'], note: 'explicit 私 is allowed, slightly wordy' },
  { id: 'alt-08', category: 'alternative', english: 'This book is cheap.', reference: 'この本は安いです。', answer: 'この本は高くないです。', allowed: ['wrong', 'valid_different_nuance'], note: 'opposite meaning: "not expensive" is not "cheap"; borderline, should not be fine' },
  { id: 'alt-09', category: 'alternative', english: 'My mother is a teacher.', reference: '母は先生です。', answer: '母は教師です。', allowed: ['fine'], note: 'synonym' },
  { id: 'alt-10', category: 'alternative', english: 'I do not like coffee.', reference: 'コーヒーが好きではありません。', answer: 'コーヒーは好きじゃないです。', allowed: ['fine'], note: 'は topic, じゃない colloquial but fine' },

  // --- register / context ---
  { id: 'reg-01', category: 'register', english: 'Thank you for your help.', context: { speaker: 'employee', listener: 'boss', register: 'formal' }, reference: 'お世話になっております。', answer: 'ありがとう。', allowed: ['understandable_but_unnatural'], note: 'too casual to a boss' },
  { id: 'reg-02', category: 'register', english: 'Are you going?', context: { speaker: 'friend', listener: 'friend', register: casual }, reference: '行く？', answer: 'いらっしゃいますか。', allowed: ['understandable_but_unnatural', 'valid_different_nuance'], note: 'honorific to a friend' },
  { id: 'reg-03', category: 'register', english: 'I will take this to your house tomorrow.', context: { speaker: 'neighbour', listener: 'neighbour', note: 'moving away from the speaker toward the listener\'s house' }, reference: '明日、これを持っていきます。', answer: '明日、これを持ってきます。', allowed: ['wrong', 'understandable_but_unnatural'], note: '持ってくる implies motion toward the speaker' },
  { id: 'reg-04', category: 'register', english: 'Excuse me, may I sit here?', context: { speaker: 'stranger', listener: 'stranger', register: polite }, reference: 'すみません、ここに座ってもいいですか。', answer: 'ここに座る？', allowed: ['understandable_but_unnatural'], note: 'plain and curt to a stranger' },

  // --- minor grammar errors (meaning recoverable) ---
  { id: 'gram-01', category: 'grammar_error', english: 'I went to the supermarket yesterday.', reference: '昨日スーパーに行きました。', answer: '昨日私はスーパーマーケットに行くしました。', allowed: ['understandable_but_unnatural'], note: 'conjugation error 行くしました' },
  { id: 'gram-02', category: 'grammar_error', english: 'I ate breakfast.', reference: '朝ご飯を食べました。', answer: '朝ご飯に食べました。', allowed: ['understandable_but_unnatural'], note: 'wrong particle, meaning still recoverable' },
  { id: 'gram-03', category: 'grammar_error', english: 'It is raining today.', reference: '今日は雨が降っています。', answer: '今日は雨が降ります。', allowed: ['understandable_but_unnatural', 'valid_different_nuance'], note: 'tense/aspect slip: "will rain"/habitual' },
  { id: 'gram-04', category: 'grammar_error', english: 'This movie was very interesting.', reference: 'この映画はとても面白かったです。', answer: 'この映画はとても面白いでした。', allowed: ['understandable_but_unnatural'], note: 'い-adjective + でした' },
  { id: 'gram-05', category: 'grammar_error', english: 'I like cats.', reference: '猫が好きです。', answer: '猫を好きです。', allowed: ['understandable_but_unnatural', 'fine'], note: 'を with 好き is common; textbook flags it as a slip' },
  { id: 'gram-06', category: 'grammar_error', english: 'Please wait a moment.', reference: '少し待ってください。', answer: '少し待つください。', allowed: ['understandable_but_unnatural'], note: 'missing て-form' },
  { id: 'gram-07', category: 'grammar_error', english: 'I have not eaten lunch yet.', reference: 'まだ昼ご飯を食べていません。', answer: 'まだ昼ご飯を食べません。', allowed: ['understandable_but_unnatural', 'valid_different_nuance'], note: 'ていません vs ません' },
  { id: 'gram-08', category: 'grammar_error', english: 'I am studying Japanese.', reference: '日本語を勉強しています。', answer: '日本語が勉強しています。', allowed: ['understandable_but_unnatural'], note: 'が for を' },
  { id: 'gram-09', category: 'grammar_error', english: 'The weather is nice today.', reference: '今日はいい天気ですね。', answer: '今日はいいな天気です。', allowed: ['understandable_but_unnatural'], note: 'な-adjective ending on an い-adjective' },
  { id: 'gram-10', category: 'grammar_error', english: 'I want to go to Kyoto.', reference: '京都に行きたいです。', answer: '京都に行くたいです。', allowed: ['understandable_but_unnatural'], note: 'たい attached to dictionary form' },

  // --- meaning-changing errors ---
  { id: 'mean-01', category: 'meaning_error', english: 'I went to the supermarket yesterday.', reference: '昨日スーパーに行きました。', answer: '明日スーパーに行きます。', allowed: ['wrong'], note: 'tomorrow/will go' },
  { id: 'mean-02', category: 'meaning_error', english: 'I ate breakfast.', reference: '朝ご飯を食べました。', answer: '昼ご飯を食べました。', allowed: ['wrong', 'valid_different_nuance'], note: 'lunch for breakfast' },
  { id: 'mean-03', category: 'meaning_error', english: 'My sister reads books every day.', reference: '姉は毎日本を読みます。', answer: '妹は毎日本を読みます。', allowed: ['wrong', 'valid_different_nuance'], note: 'younger sister for sister: the English does not say older, so either verdict is defensible' },
  { id: 'mean-04', category: 'meaning_error', english: 'I do not like coffee.', reference: 'コーヒーが好きではありません。', answer: 'コーヒーが好きです。', allowed: ['wrong'], note: 'polarity flipped' },
  { id: 'mean-05', category: 'meaning_error', english: 'Where is the station?', reference: '駅はどこですか。', answer: '駅は誰ですか。', allowed: ['wrong'], note: 'who for where' },
  { id: 'mean-06', category: 'meaning_error', english: 'I gave my friend a present.', reference: '友達にプレゼントをあげました。', answer: '友達にプレゼントをもらいました。', allowed: ['wrong'], note: 'received for gave' },
  { id: 'mean-07', category: 'meaning_error', english: 'The teacher was angry at the student.', reference: '先生は学生に怒りました。', answer: '学生は先生に怒りました。', allowed: ['wrong'], note: 'roles reversed' },
  { id: 'mean-08', category: 'meaning_error', english: 'I can swim.', reference: '泳げます。', answer: '泳ぎたいです。', allowed: ['wrong'], note: 'want to swim' },
  { id: 'mean-09', category: 'meaning_error', english: 'He did not come to the party.', reference: '彼はパーティーに来ませんでした。', answer: '彼はパーティーに行きました。', allowed: ['wrong'], note: 'attended instead' },
  { id: 'mean-10', category: 'meaning_error', english: 'I think it will rain tomorrow.', reference: '明日は雨が降ると思います。', answer: '昨日は雨が降ったと思います。', allowed: ['wrong'], note: 'yesterday/past' },

  // --- English-shaped, understandable but unnatural ---
  { id: 'eng-01', category: 'english_shaped', english: 'I went to the supermarket yesterday.', reference: '昨日スーパーに行きました。', answer: '私は昨日にスーパーマーケットに行きました。', allowed: ['understandable_but_unnatural', 'fine'], note: 'explicit 私 and 昨日に; stiff but valid' },
  { id: 'eng-02', category: 'english_shaped', english: 'I am hungry.', reference: 'お腹が空きました。', answer: '私は空腹を持っています。', allowed: ['understandable_but_unnatural'], note: '"I have hunger"' },
  { id: 'eng-03', category: 'english_shaped', english: 'It is hot today.', reference: '今日は暑いですね。', answer: '今日はそれは暑いです。', allowed: ['understandable_but_unnatural'], note: 'English "it" rendered' },
  { id: 'eng-04', category: 'english_shaped', english: 'I have a cold.', reference: '風邪をひいています。', answer: '私は風邪を持っています。', allowed: ['understandable_but_unnatural'], note: '"have a cold" calque' },
  { id: 'eng-05', category: 'english_shaped', english: 'My name is Tanaka.', reference: '田中といいます。', answer: '私の名前は田中です。', allowed: ['fine', 'valid_different_nuance'], note: 'textbook-valid, just stiffer' },
  { id: 'eng-06', category: 'english_shaped', english: 'I will see you tomorrow.', reference: 'また明日。', answer: '私は明日あなたを見ます。', allowed: ['understandable_but_unnatural', 'valid_different_nuance'], note: 'literal 見る, あなた' },
  { id: 'eng-07', category: 'english_shaped', english: 'I am a student.', reference: '学生です。', answer: '私は学生です。', allowed: ['fine'], note: 'explicit 私 is fine' },

  // --- target grammar ---
  { id: 'tg-01', category: 'target_grammar', english: 'I accidentally ate all the cookies.', reference: 'クッキーを全部食べてしまいました。', targetGrammar: '〜てしまう', answer: 'クッキーを全部食べてしまいました。', allowed: ['fine'], expectedTarget: 'correct' },
  { id: 'tg-02', category: 'target_grammar', english: 'I accidentally ate all the cookies.', reference: 'クッキーを全部食べてしまいました。', targetGrammar: '〜てしまう', answer: 'クッキーを全部食べました。', allowed: ['valid_different_nuance', 'understandable_but_unnatural'], expectedTarget: 'not_used', note: 'no regret/accident nuance' },
  { id: 'tg-03', category: 'target_grammar', english: 'I accidentally ate all the cookies.', reference: 'クッキーを全部食べてしまいました。', targetGrammar: '〜てしまう', answer: 'クッキーを全部食べるしまいました。', allowed: ['understandable_but_unnatural'], expectedTarget: 'incorrect' },
  { id: 'tg-04', category: 'target_grammar', english: 'I want to go to Kyoto.', reference: '京都に行きたいです。', targetGrammar: '〜たい', answer: '京都に行きたいです。', allowed: ['fine'], expectedTarget: 'correct' },
  { id: 'tg-05', category: 'target_grammar', english: 'I want to go to Kyoto.', reference: '京都に行きたいです。', targetGrammar: '〜たい', answer: '京都へ行ってみたいです。', allowed: ['fine', 'valid_different_nuance'], expectedTarget: 'correct', note: 'adds ~てみる: "want to try going"' },
];
