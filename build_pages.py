"""Generate static Luxembourg pages in three languages."""
import hashlib
import html
import json
import os
from pathlib import Path
from string import Template
from cities import load_cities

ROOT = Path(__file__).resolve().parent
SITE = ROOT / 'site'
SITE_NAME = 'lux-tram-range'
SITE_URL = os.environ.get('SITE_URL', 'https://tram.monbot.si').rstrip('/')
GITHUB_URL = 'https://github.com/Leyukaka/lux-tram-range'
# Author links shown in the footer and the legal page (an empty link is left out).
AUTHOR = {'name': 'Badré Yann', 'GitHub': 'https://github.com/Leyukaka', 'LinkedIn': 'https://www.linkedin.com/in/yann-badr%C3%A9-26852733/'}
LICENCES = {'cc-by': ('CC-BY 4.0', 'https://creativecommons.org/licenses/by/4.0/'), 'odbl': ('ODbL 1.0', 'https://opendatacommons.org/licenses/odbl/1-0/')}
LANGUAGES = ('fr', 'en', 'de')
esc = html.escape

def short_hash(path):
    return hashlib.sha1(path.read_bytes()).hexdigest()[:8] if path.exists() else '0'

def translations(lang):
    reference = json.loads((ROOT / 'i18n/fr.json').read_text(encoding='utf-8'))
    return {**reference, **json.loads((ROOT / f'i18n/{lang}.json').read_text(encoding='utf-8'))}

def author_line(texts):
    links = ' · '.join(f'<a href="{esc(url)}" rel="author">{esc(label)}</a>' for label, url in AUTHOR.items() if label != 'name' and url)
    return f'{esc(texts["made_by"].format(name=AUTHOR["name"]))}' + (f' · {links}' if links else '')

def contrast_text(color):
    """Black or white text on a line colour, whichever has the higher WCAG contrast (same rule as site/app.js)."""
    channels = [int(color.lstrip('#')[i:i + 2], 16) / 255 for i in (0, 2, 4)]
    linear = [v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4 for v in channels]
    luminance = 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]
    return '#111' if (luminance + 0.05) / (0.0056 + 0.05) >= 1.05 / (luminance + 0.05) else '#fff'

CLASSIC = 'classique/'  # the previous 2D map, kept one click away from the home page

def path_for(lang, page=''):
    return '/' + (lang + '/' if lang != 'fr' else '') + page

def render(lang, page, title, body, config=None, script='app.js', noindex=False):
    texts = translations(lang)
    # The 404 page is served for any missing URL: no canonical nor alternates, and kept out of the index.
    alternates = '' if page == '404.html' else ''.join(f'<link rel="alternate" hreflang="{code}" href="{esc(SITE_URL + path_for(code, page))}">' for code in LANGUAGES)
    seo = '<meta name="robots" content="noindex">' if page == '404.html' or noindex else f'<link rel="canonical" href="{esc(SITE_URL + path_for(lang, page))}">'
    switch = ' '.join(f'<a data-language href="{path_for(code, page)}" lang="{code}" hreflang="{code}"{' aria-current="page"' if code == lang else ''}>{code.upper()}</a>' for code in LANGUAGES)
    head = f'<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>{esc(title)}</title><meta name="description" content="{esc(texts["description"])}">{seo}{alternates}<link rel="icon" href="/favicon.svg"><link rel="stylesheet" href="/styles.css?v={short_hash(SITE / "styles.css")}">'
    header = f'<header class="site-header"><a href="{path_for(lang)}">{esc(texts["site_title"])}</a><nav aria-label="{esc(texts["languages"])}">{switch}</nav></header>'
    footer = f'<footer class="site-footer"><p><a href="{path_for(lang, "mentions-legales/")}">{esc(texts["legal_title"])}</a> · <a href="{GITHUB_URL}">{esc(texts["source_code"])}</a></p><p>{author_line(texts)}</p><p>{texts["credits"]}</p><p>{esc(texts["translation_notice"])}</p></footer>'
    blob = json.dumps({'fallback': translations('fr'), 'messages': texts}, ensure_ascii=False).replace('</', '<\\/')
    scripts = f'<script id="i18n" type="application/json">{blob}</script>'
    if config:
        scripts += '<script id="city-config" type="application/json">' + json.dumps(config, ensure_ascii=False).replace('</', '<\\/') + '</script>'
        scripts += f'<script type="module" src="/{script}?v={short_hash(SITE / script)}"></script>'
    # Language links carry the map state (also for copy link and open in a new tab); app.js refreshes them.
    scripts += f'<script src="/lang.js?v={short_hash(SITE / "lang.js")}"></script>'
    return f'<!doctype html><html lang="{lang}"><head>{head}</head><body>{header}<main class="page">{body}</main>{footer}{scripts}</body></html>'

def faq(texts, sources=None):
    content = ''.join(f'<details class="faq"><summary>{esc(texts[key + "_q"])}</summary><p>{esc(texts[key + "_a"])}</p></details>' for key in ('method', 'bus', 'sources', 'limits'))
    if sources:
        gtfs = sources['gtfs']
        period = gtfs.get('servicePeriod') or []
        detail = texts['reference'].format(date=sources['referenceDate'], period=' - '.join(str(v) for v in period), fetched=gtfs.get('fetchedAt', ''))
        content += f'<p>{esc(detail)}</p>'
    return f'<section class="section"><h2>{esc(texts["faq"])}</h2>{content}</section>'

def render_city(city, cities, lang):
    texts = translations(lang)
    sources = json.loads((ROOT / 'sources' / f'{city["slug"]}.json').read_text(encoding='utf-8'))
    stats = sources['stats']
    data = json.loads((SITE / 'data' / f'{city["slug"]}.json').read_text(encoding='utf-8'))
    lines = stats['lines']
    fastest = min(lines, key=lambda line: line['headway'])
    labels = [(f'{stats["within30"]} %', texts['stat_reach'].format(center=stats['center'])), (str(stats['railStations']), texts['rail_stations']), (texts['minutes'].format(n=f'{fastest["headway"]:g}'), texts['stat_frequency'].format(line=fastest['name'])), (texts['minutes'].format(n=stats['farthestMinutes']), texts['stat_farthest'].format(station=stats['farthestStation']))]
    tiles = ''.join(f'<div class="stat"><strong>{esc(value)}</strong><span>{esc(label)}</span></div>' for value, label in labels)
    rows = []
    for line in lines:
        info = line if line.get('longName') else next((info for info in data['routeInfo'].values() if info['name'] == line['name'] and info['mode'] == line['mode']), line)
        color = line['color']
        foreground = contrast_text(color)
        rows.append(f'<tr><td><span class="line-badge" title="{esc(info.get("longName", line["name"]))}" style="background:{esc(color)};color:{foreground}">{esc(line["name"])}</span> {esc(info.get("longName") or texts["mode_" + line["mode"]])}</td><td>{line["stations"]}</td><td>~{esc(texts["minutes"].format(n=f'{line["headway"]:g}'))}</td></tr>')
    items = ''.join(f'<a class="city-item" data-name="{esc(other["name"])}" href="{path_for(lang, other["path"])}">{esc(other["name"])}</a>' for other in cities)
    others = ''.join(f'<a href="{path_for(lang, other["path"])}">{esc(other["name"])}</a>' for other in cities if other['slug'] != city['slug'])
    values = {key: esc(value) for key, value in texts.items()}
    values.update(name=esc(city['name']), headline=esc(texts['map_title'].format(name=city['name'])), city_items=items, search_placeholder=esc(texts['search_placeholder'].format(example=city['searchExample'])), stat_tiles=tiles, line_rows=''.join(rows), faq_html=faq(texts, sources), other_maps=others, stats_title=esc(texts['stats_title'].format(name=city['name'])), network=esc(city['network']), path_3d=path_for(lang, city['path'] + '3d/'))
    body = Template((ROOT / 'templates/city.html').read_text(encoding='utf-8')).substitute(values)
    config = {key: city[key] for key in ('slug', 'name', 'defaultFrom', 'areaKey', 'defaultMax', 'scaleMax') if key in city}
    config.update(dataVersion=short_hash(SITE / 'data' / f'{city["slug"]}.json'), railNoun=texts['rail_noun'], railStations=texts['rail_stations'], busNoun=texts['mode_bus'])
    return render(lang, city['path'] + CLASSIC, texts['map_title'].format(name=city['name']), body, config)

def render_3d(city, lang):
    """Trial 3D view (R17): same data and state as the map, on the relief of the country. Kept out of the index."""
    texts = translations(lang)
    values = {key: esc(value) for key, value in texts.items()}
    values.update(headline=esc(texts['title_3d'].format(name=city['name'])), search_placeholder=esc(texts['search_placeholder'].format(example=city['searchExample'])), path_2d=path_for(lang, city['path'] + CLASSIC))
    body = Template((ROOT / 'templates/3d.html').read_text(encoding='utf-8')).substitute(values)
    data = SITE / 'data'
    config = {key: city[key] for key in ('slug', 'name', 'defaultFrom', 'areaKey', 'defaultMax', 'scaleMax') if key in city}
    config.update(
        dataVersion=short_hash(data / f'{city["slug"]}.json'),
        linesVersion=short_hash(data / f'{city["slug"]}-lines.json'),
        terrainVersions={name: short_hash(data / 'terrain' / f'{city["slug"]}-{name}.json') for name in ('country', 'city')},
        railNoun=texts['rail_noun'], railStations=texts['rail_stations'], busNoun=texts['mode_bus'],
    )
    return render(lang, city['path'] + '3d/', texts['title_3d'].format(name=city['name']), body, config, script='app3d.js', noindex=True)

def render_wow(city, lang):
    """Home page: the train graph in relief. Its own shell, stylesheet and texts (i18n/wow/)."""
    texts = {**translations(lang), **json.loads((ROOT / 'i18n/wow/fr.json').read_text(encoding='utf-8')), **json.loads((ROOT / f'i18n/wow/{lang}.json').read_text(encoding='utf-8'))}
    fallback = {**translations('fr'), **json.loads((ROOT / 'i18n/wow/fr.json').read_text(encoding='utf-8'))}
    page = city['path']
    values = {key: esc(value) for key, value in texts.items()}
    switch = ' '.join(f'<a data-language href="{path_for(code, page)}" lang="{code}" hreflang="{code}"{' aria-current="page"' if code == lang else ''}>{code.upper()}</a>' for code in LANGUAGES)
    values.update({key: value for key, value in texts.items() if key.startswith('wow_guide_')})  # our own texts, with <b> for the gestures
    values.update(credits=texts['credits'], search_placeholder=esc(texts['search_placeholder'].format(example=city['searchExample'])), path_home=path_for(lang, city['path']), path_2d=path_for(lang, city['path'] + CLASSIC), path_3d=path_for(lang, city['path'] + '3d/'), path_legal=path_for(lang, 'mentions-legales/'), language_links=switch)
    body = Template((ROOT / 'templates/wow.html').read_text(encoding='utf-8')).substitute(values)
    data = SITE / 'data'
    config = {key: city[key] for key in ('slug', 'name', 'defaultFrom') if key in city}
    config.update(dataVersion=short_hash(data / f'{city["slug"]}.json'), terrainVersions={name: short_hash(data / 'terrain' / f'{city["slug"]}-{name}.json') for name in ('country', 'city')})
    # Optional layers: the road graph of the car mode (build_roads.py) and the aerial photo tiles (build_ortho.py).
    for key, name in (('roadsVersion', f'{city["slug"]}-roads.json'), ('orthoVersion', f'ortho/{city["slug"]}.json')):
        if (data / name).exists():
            config[key] = short_hash(data / name)
    alternates = ''.join(f'<link rel="alternate" hreflang="{code}" href="{esc(SITE_URL + path_for(code, page))}">' for code in LANGUAGES)
    as_json = lambda value: json.dumps(value, ensure_ascii=False).replace('</', '<\\/')
    head = f'<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>{esc(texts["wow_page_title"])}</title><meta name="description" content="{esc(texts["wow_standfirst"])}"><link rel="canonical" href="{esc(SITE_URL + path_for(lang, page))}">{alternates}<meta name="color-scheme" content="light dark"><link rel="icon" href="/favicon.svg"><link rel="stylesheet" href="/wow.css?v={short_hash(SITE / "wow.css")}">'
    scripts = f'<script id="i18n" type="application/json">{as_json({"fallback": fallback, "messages": texts})}</script><script id="city-config" type="application/json">{as_json(config)}</script><script type="module" src="/wow.js?v={short_hash(SITE / "wow.js")}"></script><script src="/lang.js?v={short_hash(SITE / "lang.js")}"></script>'
    return f'<!doctype html><html lang="{lang}"><head>{head}</head><body class="wow">{body}{scripts}</body></html>'

def main():
    cities = load_cities()
    urls = []
    for lang in LANGUAGES:
        texts = translations(lang)
        pages = {'mentions-legales/': render(lang, 'mentions-legales/', texts['legal_title'], f'<section class="legal-copy"><h1>{esc(texts["legal_title"])}</h1><p>{texts["legal_text"]}</p><p>{author_line(texts)}</p><p>{esc(texts["licences"])}</p></section>')}
        for city in cities:
            pages[city['path'] + CLASSIC] = render_city(city, cities, lang)
            if (SITE / 'data' / 'terrain' / f'{city["slug"]}-country.json').exists():
                pages[city['path']] = render_wow(city, lang)
        trials = {city['path'] + '3d/': render_3d(city, lang) for city in cities if (SITE / 'data' / f'{city["slug"]}-lines.json').exists()}
        for page, content in {**pages, **trials}.items():
            output = SITE / path_for(lang, page).lstrip('/') / 'index.html'
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_text(content, encoding='utf-8')
            if page not in trials:  # the 3D trial stays out of the sitemap
                urls.append(SITE_URL + path_for(lang, page))
        error = render(lang, '404.html', texts['not_found'], f'<h1>{esc(texts["not_found"])}</h1><a href="{path_for(lang)}">{esc(texts["home"])}</a>')
        (SITE / path_for(lang, '404.html').lstrip('/')).write_text(error, encoding='utf-8')
    (SITE / 'sitemap.xml').write_text('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' + ''.join(f'<url><loc>{esc(url)}</loc></url>' for url in urls) + '</urlset>', encoding='utf-8')
    (SITE / 'robots.txt').write_text(f'User-agent: *\nAllow: /\nSitemap: {SITE_URL}/sitemap.xml\n', encoding='utf-8')

if __name__ == '__main__':
    main()
