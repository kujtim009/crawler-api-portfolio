const { parseCurl } = require('../src/public/curl-import.js');

test('browser Bash GET preserves query encoding, duplicate parameters and headers', () => {
  const {request} = parseCurl("curl 'https://example.com/?q=a%20b&q=c' \\\n -H 'Accept: text/html' \\\n -b 'sid=fixture; name=value' --compressed");
  expect(request).toMatchObject({url:'https://example.com/?q=a%20b&q=c',method:'GET',headers:{Accept:'text/html',Cookie:'sid=fixture; name=value'}});
  expect(request.body).toBeUndefined();
});
test('JSON POST and adjacent Bash quote escapes are preserved', () => {
  const {request} = parseCurl(String.raw`curl 'https://example.com/' -H 'Content-Type: application/json' --data-raw '{"name":"O'\''Brien"}'`);
  expect(request.body).toBe(`{"name":"O'Brien"}`);
  expect(request.method).toBe('POST');
});
test('form POST joins repeated literal data and encodes data-urlencode values', () => {
  expect(parseCurl("curl https://example.com -d 'a=1' --data-urlencode 'q=a b&c'").request.body).toBe('a=1&q=a%20b%26c');
});
test('GET data appends before fragment without rewriting existing query', () => {
  const {request} = parseCurl("curl 'https://example.com/?old=%2f#fragment' -G --data-urlencode 'q=hello world'");
  expect(request.url).toBe('https://example.com/?old=%2f&q=hello%20world#fragment');
  expect(request.body).toBeUndefined();
});
test('Bash ANSI quoted body handles escaped newlines without shell execution', () => {
  expect(parseCurl("curl https://example.com --data-raw $'line1\\nline2'").request.body).toBe('line1\nline2');
});
test('explicit method and literal at-sign body work', () => {
  expect(parseCurl("curl --url=https://example.com -XPATCH --data-raw '@literal'").request).toMatchObject({method:'PATCH',body:'@literal'});
});
test.each([
 "curl https://example.com --data @private.txt",
 "curl https://example.com --data-binary @private.txt",
 "curl https://example.com --data-urlencode name@private.txt",
 "curl https://example.com -F file=@private.txt",
 "curl https://example.com --proxy http://proxy",
 "curl https://example.com https://other.example.com",
 "curl https://example.com; echo bad",
 'curl "https://example.com/$(whoami)"',
 "curl 'https://example.com/",
 "curl https://example.com -H 'X: first' -H 'x: second'",
 "curl https://example.com -XGET -d body",
 "curl https://example.com -b cookies.txt",
])('unsupported or ambiguous command is rejected: %s', command => {
  expect(() => parseCurl(command)).toThrow();
});
test('literal command-looking body remains inert text', () => {
  expect(parseCurl("curl https://example.com --data-raw '$(whoami); echo test'").request.body).toBe('$(whoami); echo test');
});
