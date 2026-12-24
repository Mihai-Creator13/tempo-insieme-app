# Tempo insieme

Una web app installabile per concordare il tempo di gioco in famiglia. Include modalità demo locale e supporto per collegare due dispositivi tramite Supabase.

## Pubblicazione

Abilita **Settings → Pages → Build and deployment → Source → GitHub Actions** in questo repository. Il workflow pubblica automaticamente il sito a ogni push sul branch `main`.

Quando GitHub Pages mostra l’indirizzo del sito, aprilo su iPhone con Safari e scegli **Condividi → Aggiungi a Home**.

## Avvio locale

Servi la cartella con un server web locale:

```sh
python3 -m http.server 8080
```

Apri `http://localhost:8080` nel browser. La fotocamera richiede un contesto sicuro (HTTPS o localhost). Per installarla su iPhone, pubblica il sito su HTTPS, aprilo in Safari, tocca **Condividi → Aggiungi a Home**.

## Funzioni

- Account genitore/figlio, invito famiglia, richieste di gioco, approvazione e chat in tempo reale con Supabase.
- Limite configurabile, pausa, sessioni, calendario e periodo fisso di 5 minuti.
- Analisi facoltativa del volto sul dispositivo con MediaPipe: non salva né trasmette video o landmarks.
- Installabile come PWA su iPhone e utilizzabile in modalità demo locale senza configurazione.

## Collegare due telefoni

Segui [`SUPABASE_SETUP.md`](SUPABASE_SETUP.md): il progetto Supabase è già configurato e `supabase/schema.sql` va eseguito nel SQL Editor. Non mettere mai una chiave `service_role` nel browser.

Workflow di pubblicazione: `.github/workflows/deploy-pages.yml`.

L’IA rileva solo la presenza di un volto; non può sapere se la persona sta giocando o guardando il monitor. Gli avvisi automatici push mentre l’app è chiusa richiedono ancora un servizio push dedicato. La fotocamera è facoltativa e l’analisi resta sul dispositivo.
