<?php
/**
 * ASN Team Logo Fetcher (Spordle leagues)
 * Atlantic Sports Network
 *
 * The GitHub scraper reads each Spordle league's public "Teams" page and saves  team name -> logo address
 * into spordle.json ("teamLogos"). This downloads each logo once from Spordle's public image storage, saves a
 * web-sized PNG and adds the teams to
 *     /asn/data/logos.json      (GrayJay and RYNA logos already in it are kept)
 *     /asn/logos/<league>/<team>.png
 *
 * Run by hand from cPanel Cron Jobs (one-off time), then again whenever a new team appears:
 *     php /home/qaygktb7/public_html/asn/scraper/logos-spordle-php.php > /home/qaygktb7/public_html/asn/scraper/logos_spordle_log.txt 2>&1
 * Safe to run again any time: logos already saved are not downloaded again.
 */

define('SITE_DIR',  getenv('ASN_SITE_DIR') ?: dirname(__DIR__));
define('DATA_DIR',  SITE_DIR . '/data');
define('LOGO_DIR',  SITE_DIR . '/logos');
define('OUT_FILE',  DATA_DIR . '/logos.json');
define('SPORDLE_FILE', DATA_DIR . '/spordle.json');
define('URL_PREFIX', '/asn/logos');
define('ALLOWED_HOST', getenv('ASN_LOGO_HOST') ?: 'hcr-filestorage-public.s3.ca-central-1.amazonaws.com');
const MAX_PX = 256;

function asn_log($m) { echo '[' . date('Y-m-d H:i:s T') . "] {$m}\n"; }

function http_get($url, $quiet = false) {
    $ch = curl_init($url);
    curl_setopt_array($ch, [
        CURLOPT_RETURNTRANSFER => true, CURLOPT_TIMEOUT => 25, CURLOPT_CONNECTTIMEOUT => 10,
        CURLOPT_FOLLOWLOCATION => false, CURLOPT_ENCODING => '',
        CURLOPT_USERAGENT => 'Mozilla/5.0 (compatible; ASN-Scraper/1.0; +https://atlanticsportsnetwork.ca)',
    ]);
    $body = curl_exec($ch); $code = curl_getinfo($ch, CURLINFO_HTTP_CODE); $err = curl_error($ch); curl_close($ch);
    if ($body === false || $code !== 200) { if (!$quiet) asn_log("  [fetch failed] {$url} HTTP {$code} {$err}"); return null; }
    return $body;
}
function slug($s) { $s = strtolower(trim($s)); $s = preg_replace('/[^a-z0-9]+/', '-', $s); return trim($s, '-') ?: 'team'; }
function norm($s) { return strtoupper(trim(preg_replace('/\s+/', ' ', $s))); }

function save_logo($bytes, $path) {
    if (!function_exists('imagecreatefromstring')) { file_put_contents($path, $bytes); return 'original'; }
    $im = @imagecreatefromstring($bytes);
    if (!$im) return null;
    $w = imagesx($im); $h = imagesy($im);
    $scale = min(1, MAX_PX / max($w, $h));
    $nw = max(1, (int)round($w * $scale)); $nh = max(1, (int)round($h * $scale));
    $out = imagecreatetruecolor($nw, $nh);
    imagealphablending($out, false); imagesavealpha($out, true);
    imagefill($out, 0, 0, imagecolorallocatealpha($out, 0, 0, 0, 127));
    imagecopyresampled($out, $im, 0, 0, 0, 0, $nw, $nh, $w, $h);
    $ok = imagepng($out, $path, 9);
    imagedestroy($im); imagedestroy($out);
    return $ok ? "{$nw}x{$nh}" : null;
}

// ───────── main ─────────
if (is_file(__DIR__ . '/paused.txt')) { echo "paused.txt present - not running\n"; exit(0); }
$lockFp = fopen(__DIR__ . '/.scraper.lock.' . basename(__FILE__), 'c');
if ($lockFp && !flock($lockFp, LOCK_EX | LOCK_NB)) { echo "previous run still going\n"; exit(0); }

if (!is_file(SPORDLE_FILE)) { echo "spordle.json not found\n"; exit(1); }
$sp = json_decode(file_get_contents(SPORDLE_FILE), true) ?: [];
if (!is_dir(DATA_DIR)) mkdir(DATA_DIR, 0755, true);
if (!is_dir(LOGO_DIR)) mkdir(LOGO_DIR, 0755, true);
$prev = is_file(OUT_FILE) ? (json_decode(file_get_contents(OUT_FILE), true)['teams'] ?? []) : [];
$teams = $prev;
asn_log('=== ASN Spordle Logo Fetcher started ===');

$logoByName = [];
foreach (($sp['teamLogos'] ?? []) as $name => $url) $logoByName[norm($name)] = $url;
if (!$logoByName) { asn_log('No teamLogos in spordle.json yet. The updated GitHub scraper has to run once first (Actions > Run workflow), then upload spordle.json.'); exit(1); }
asn_log(count($logoByName) . ' team logo addresses found');

// league => [team name => true], from standings, skaters, goalies and both sides of every game
$found = [];
foreach (['standings', 'skaters', 'goalies'] as $k) foreach (($sp[$k] ?? []) as $r) if (!empty($r['team'])) $found[$r['league']][$r['team']] = true;
foreach (($sp['games'] ?? []) as $g) foreach (['awayTeam', 'homeTeam'] as $k) if (!empty($g[$k])) $found[$g['league']][$g[$k]] = true;

$new = 0; $skipped = 0; $failed = 0; $nomatch = [];
foreach ($found as $league => $list) {
    asn_log("── {$league} ──");
    $dirRel = slug($league);
    if (!is_dir(LOGO_DIR . '/' . $dirRel)) mkdir(LOGO_DIR . '/' . $dirRel, 0755, true);
    foreach (array_keys($list) as $name) {
        $key = $league . '|' . $name;
        $url = $logoByName[norm($name)] ?? null;
        if (!$url) { $nomatch[] = "{$league}: {$name}"; continue; }
        $rel = URL_PREFIX . '/' . $dirRel . '/' . slug($name) . '.png';
        $abs = SITE_DIR . '/logos/' . $dirRel . '/' . slug($name) . '.png';
        if (isset($prev[$key]) && ($prev[$key]['src'] ?? '') === $url && is_file($abs)) { $skipped++; $teams[$key] = $prev[$key]; continue; }
        $pu = parse_url($url); $hostport = ($pu['host'] ?? '') . (isset($pu['port']) ? ':' . $pu['port'] : '');
        if ($hostport !== ALLOWED_HOST || ($pu['scheme'] ?? '') !== (getenv('ASN_LOGO_HOST') ? 'http' : 'https')) {
            asn_log("  [skipped: unexpected host] {$name}"); $failed++; continue;
        }
        // try the full-size picture first, then the small one the page shows
        $img = null;
        $big = str_replace('/logos/small/', '/logos/', $url);
        if ($big !== $url) $img = http_get($big, true);
        if ($img === null) $img = http_get($url);
        if ($img === null) { $failed++; continue; }
        $info = save_logo($img, $abs);
        if ($info === null) { asn_log("  [not an image] {$name}"); $failed++; continue; }
        $teams[$key] = ['name' => $name, 'league' => $league, 'src' => $url, 'file' => $rel];
        asn_log("  saved {$name} -> " . basename($abs) . " ({$info})");
        $new++;
    }
}
if ($nomatch) { asn_log('No logo found on the Teams page for: ' . implode('; ', array_unique($nomatch))); }

ksort($teams);
file_put_contents(OUT_FILE, json_encode(['updated' => date('c'), 'teams' => $teams], JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));
asn_log("=== Done: {$new} new, {$skipped} unchanged, {$failed} failed, " . count($nomatch) . ' without a logo, ' . count($teams) . ' teams in logos.json ===');
