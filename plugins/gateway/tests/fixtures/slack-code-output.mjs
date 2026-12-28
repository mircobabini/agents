// Model-output fixtures for the Slack code filter: [name, input, expected slackifyMarkdown output].
export const SLACK_CODE_OUTPUT_FIXTURES = [
  [
    "prose arrows and curly quotes are correct typography and stay",
    "Go to Memberships → Settings → Levels, then click “Save”. It’s live.",
    "Go to Memberships → Settings → Levels, then click “Save”. It’s live.",
  ],
  [
    "every arrow variant in a fence becomes its ASCII operator",
    "```php\n$a → $b;\n$c ⟶ $d;\n$arr = [ 'k' ⇒ 'v', 'j' ⟹ 'w' ];\n$x ← 1; $y ⟵ 2;\n$p ↔ $q ⟷ $r;\n```",
    "```\n$a -&gt; $b;\n$c -&gt; $d;\n$arr = [ 'k' =&gt; 'v', 'j' =&gt; 'w' ];\n$x &lt;- 1; $y &lt;- 2;\n$p &lt;-&gt; $q &lt;-&gt; $r;\n```",
  ],
  [
    "fat arrow inside inline code",
    "Use `[ ‘level’ ⇒ 2 ]` as the args.",
    "Use `[ 'level' =&gt; 2 ]` as the args.",
  ],
  [
    "curly quotes inside a fence are straightened, prose around it is not",
    "Add this (it’s safe):\n```php\nadd_filter( ‘acme_checkout_level’, “my_func” );\n```\nThat’s it.",
    "Add this (it’s safe):\n```\nadd_filter( 'acme_checkout_level', \"my_func\" );\n```\nThat’s it.",
  ],
  [
    "straight quotes in inline code are left exactly as written",
    "Set `define( 'WP_DEBUG', true );` in wp-config.php.",
    "Set `define( 'WP_DEBUG', true );` in wp-config.php.",
  ],
  [
    "unbackticked call in prose gets straight quotes, the rest of the sentence keeps its typography",
    "Hook it with add_filter( ‘acme_email_body’, ‘my_func’ ) and you’re done — “easy”.",
    "Hook it with add_filter( 'acme_email_body', 'my_func' ) and you’re done — “easy”.",
  ],
  [
    "method, static, and nested call shapes in prose",
    "Try $level->get( “name” ), Acme_Field::get( ‘x’, array( ‘y’ ) ) or acme_getOption(“z”).",
    "Try $level->get( \"name\" ), Acme_Field::get( 'x', array( 'y' ) ) or acme_getOption(\"z\").",
  ],
  [
    "a parenthetical after a space is not a call",
    "The field (called “Company”) is optional.",
    "The field (called “Company”) is optional.",
  ],
  [
    "unclosed fence runs to the end, is closed, and gets the code fixes",
    "Here you go:\n```php\nadd_action( ‘init’, fn() → **x** );",
    "Here you go:\n```\nadd_action( 'init', fn() -&gt; **x** );\n```",
  ],
  [
    "a lone trailing fence with no body is left alone",
    "Done.\n```",
    "Done.\n```",
  ],
  [
    "a trailing fence with only a language tag is left alone",
    "Example:\n```php",
    "Example:\n```php",
  ],
  [
    "a ``` mentioned mid-sentence does not open a fence",
    "Wrap it in ``` and keep **this** bold → ok",
    "Wrap it in ``` and keep *this* bold → ok",
  ],
  [
    "Slack links and Markdown links are never rewritten, even with arrows or quotes in them",
    "See <https://example.com/a→b(“q”)|docs> or [get_option(‘q’)](https://example.com/“q”).",
    "See <https://example.com/a→b(“q”)|docs> or <https://example.com/“q”|get_option(‘q’)>.",
  ],
  [
    "a bare URL in prose is untouched, even with a quoted call shape",
    "Docs: https://docs.example.com/hooks/ → filters; see https://example.com/foo(“bar”) now",
    "Docs: https://docs.example.com/hooks/ → filters; see https://example.com/foo(“bar”) now",
  ],
  [
    "a URL inside a fence keeps its text but its angle brackets are escaped",
    "```\n<https://example.com/?a=1&b=2>\n```",
    "```\n&lt;https://example.com/?a=1&amp;b=2&gt;\n```",
  ],
  [
    "mixed reply: prose, inline, fence, prose",
    "**Fix:** call `get_option(‘x’)` → then:\n```js\nconst f = (a) ⇒ a;\n```\nArrow → in prose stays.",
    "*Fix:* call `get_option('x')` → then:\n```\nconst f = (a) =&gt; a;\n```\nArrow → in prose stays.",
  ],
];
