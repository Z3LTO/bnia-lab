"""Test de bout en bout de Tampon (tampon/), en mode local (sans compte), avec des données d'essai.
Parcours : devis accepté -> facture -> facture en retard -> relance préparée -> relance notée -> payée.
Lancer depuis la racine du dépôt : python3 tests/tampon_test.py   (nécessite playwright + chromium)"""
import asyncio, datetime as dt, functools, http.server, json, pathlib, threading
from playwright.async_api import async_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = pathlib.Path('/tmp/tampon_shots'); OUT.mkdir(exist_ok=True)
D = lambda n: (dt.date.today() + dt.timedelta(days=n)).isoformat()

# Données d'essai : un artisan, deux clients, un devis envoyé il y a 15 jours, une facture en retard de 12 jours.
SEED = {
    "profile": {"prenom": "Paul", "nom": "Test", "entreprise": "Plomberie Test", "metier": "artisan", "plan": "essai",
                "trialStart": D(0), "statut": "micro", "siret": "73282932000074", "adresse": "1 rue du Port", "cp": "17000",
                "ville": "La Rochelle", "email": "paul@exemple.fr", "iban": "FR7630006000011234567890189", "delai": 30},
    "clients": [
        {"id": "cli00001", "type": "part", "nom": "Mme Durand", "adresse": "2 quai Valin", "cp": "17000", "ville": "La Rochelle", "email": "durand@exemple.fr"},
        {"id": "cli00002", "type": "pro", "nom": "SARL Océan", "adresse": "5 av. Marillac", "cp": "17000", "ville": "La Rochelle", "email": "compta@exemple.fr", "siren": "732829320"},
    ],
    "docs": [
        {"id": "dev00001", "type": "devis", "num": "D-2026-001", "clientId": "cli00001", "date": D(-15), "ech": D(15), "created": 1,
         "lignes": [{"d": "Remplacement chauffe-eau", "q": 1, "u": "u", "pu": 900, "tva": 10}], "finalized": D(-15)},
        {"id": "fac00001", "type": "facture", "num": "F-2026-001", "clientId": "cli00002", "date": D(-42), "ech": D(-12), "created": 2,
         "lignes": [{"d": "Dépannage", "q": 2, "u": "h", "pu": 60, "tva": 20}], "finalized": D(-42)},
    ],
    "seq": {"F-2026": 1, "D-2026": 1},
}

errors, checks = [], []
def ok(cond, label):
    checks.append(label)
    if not cond: errors.append(label)

class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass

def serve():
    h = functools.partial(Quiet, directory=str(ROOT))
    s = http.server.ThreadingHTTPServer(('127.0.0.1', 0), h)
    threading.Thread(target=s.serve_forever, daemon=True).start()
    return s

async def db(pg):
    return json.loads(await pg.evaluate("localStorage.getItem('tampon.v3')"))

async def main():
    s = serve(); url = f'http://127.0.0.1:{s.server_address[1]}/tampon/'
    async with async_playwright() as p:
        b = await p.chromium.launch()
        ctx = await b.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=2, accept_downloads=True)
        await ctx.add_init_script(f"if(!sessionStorage.seeded){{localStorage.setItem('tampon.v3',{json.dumps(json.dumps(SEED))});sessionStorage.seeded=1}}")
        await ctx.route('**/fonts.g*/**', lambda r: r.abort())
        pg = await ctx.new_page()
        pg.on('pageerror', lambda e: errors.append('JS : ' + str(e)))
        await pg.goto(url + '#journee'); await pg.wait_for_timeout(600)
        await pg.screenshot(path=str(OUT / '1-journee.png'), full_page=True)
        ok(not await pg.evaluate('document.documentElement.scrollWidth>innerWidth'), 'pas de défilement horizontal')

        todo = await pg.inner_text('#todo')
        ok('SARL Océan' in todo and 'retard' in todo.lower(), 'la facture en retard apparaît dans la journée')
        ok('Mme Durand' in todo and 'devis' in todo.lower(), 'le devis sans réponse apparaît dans la journée')

        # 1) relance de la facture en retard
        card = pg.locator('#todo .card', has_text='SARL Océan')
        await card.locator('[data-act="mail"]').click(); await pg.wait_for_timeout(300)
        body = await pg.inner_text('#mBody')
        ok('F-2026-001' in body and '120,00' in body, 'relance : bon numéro et bon montant (120 €, micro-entreprise sans TVA)')
        ok(await pg.locator('#mMailto').count() == 1, 'relance : bouton « Ouvrir mon email » présent')
        href = await pg.get_attribute('#mMailto', 'href')
        ok(href.startswith('mailto:compta%40exemple.fr') or href.startswith('mailto:compta@exemple.fr'), 'relance : adresse du client dans le mail')
        await pg.screenshot(path=str(OUT / '2-relance.png'), full_page=True)
        await pg.click('#mSent'); await pg.wait_for_timeout(300)
        fac = next(d for d in (await db(pg))['docs'] if d['id'] == 'fac00001')
        ok(len(fac.get('relances', [])) == 1 and fac['relances'][0]['niveau'] == 1, 'relance notée dans la facture (niveau 1)')

        # 2) devis accepté -> facture
        await pg.goto(url + '#journee'); await pg.wait_for_timeout(400)
        card = pg.locator('#todo .card', has_text='Mme Durand')
        await card.locator('[data-act="accept"]').click(); await pg.wait_for_timeout(500)
        await pg.screenshot(path=str(OUT / '3-apres-acceptation.png'), full_page=True)
        data = await db(pg)
        dev = next(d for d in data['docs'] if d['id'] == 'dev00001')
        ok(bool(dev.get('accepte')), 'devis marqué accepté')
        new = [d for d in data['docs'] if d['type'] == 'facture' and d.get('devis') == 'dev00001']
        ok(len(new) == 1, 'une facture créée à partir du devis')
        if new:
            ok(new[0]['clientId'] == 'cli00001' and new[0]['lignes'][0]['pu'] == 900, 'facture reprend client et lignes du devis')

        # 3) la facture relancée est payée : on l'enregistre depuis sa fiche
        await pg.goto(url + '#documents'); await pg.wait_for_timeout(400)
        await pg.click('[data-open-doc="fac00001"]'); await pg.wait_for_timeout(400)
        await pg.click('[data-va="paid"]'); await pg.wait_for_timeout(300)
        await pg.select_option('#pMode', index=0); await pg.click('#pOk'); await pg.wait_for_timeout(400)
        fac = next(d for d in (await db(pg))['docs'] if d['id'] == 'fac00001')
        ok(bool(fac.get('paid')), 'facture marquée payée, avec date et moyen de paiement')
        await pg.goto(url + '#journee'); await pg.wait_for_timeout(400)
        ok('SARL Océan' not in await pg.inner_text('#todo'), 'plus rien à faire pour la facture payée')

        # 4) PDF de la facture : se génère sans erreur
        await pg.goto(url + '#documents'); await pg.wait_for_timeout(400)
        await pg.click('[data-open-doc="fac00001"]'); await pg.wait_for_timeout(400)
        async with pg.expect_download(timeout=20000) as dl: await pg.click('[data-va="pdf"]')
        ok((await dl.value).suggested_filename.endswith('.pdf'), 'PDF de la facture téléchargé')
        async with pg.expect_download(timeout=20000) as dl: await pg.click('[data-va="fx"]')
        ok((await dl.value).suggested_filename.endswith('.pdf'), 'facture électronique Factur-X téléchargée')
        await pg.screenshot(path=str(OUT / '4-fin.png'), full_page=True)
        await b.close()
    s.shutdown()
    for c in checks: print(('ÉCHEC ' if c in errors else 'ok    ') + c)
    for e in errors:
        if e not in checks: print('ÉCHEC ' + e)
    print(f"\n{len(checks) - len([e for e in errors if e in checks])}/{len(checks)} contrôles réussis")
    raise SystemExit(1 if errors else 0)

asyncio.run(main())
