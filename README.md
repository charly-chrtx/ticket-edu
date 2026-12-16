<div align="center">

# [Ticket-edu.com](https://ticket-edu.com)
### Le système de support collaboratif moderne, sécurisé et sans friction

![Version](https://img.shields.io/badge/Version-v2.1.0-blue?style=for-the-badge&logo=appveyor)
![Security](https://img.shields.io/badge/Security-E2EE-green?style=for-the-badge&logo=lock)
![License](https://img.shields.io/badge/License-MIT-orange?style=for-the-badge)

<br/>

![Interface principale](assets/misc/0.png)

</div>

---

## L’essence du projet

> **Ticket** est un outil de gestion du support technique pensé pour aller à l’essentiel.  
Pas d’inscription, pas de mots de passe à retenir, pas d’interface inutilement complexe.

Avec Ticket, vous créez en quelques secondes un **espace de support privé**, prêt à être partagé avec votre équipe.  
Chaque espace fonctionne avec un **code unique généré automatiquement**, garantissant un accès contrôlé sans sacrifier la simplicité.

- Aucun compte requis  
- Mise en place instantanée  
- Contrôle total pour le owner

---

## Une expérience utilisateur repensée

<div align="center">

### Un design au service de l’usage

</div>

L’interface n’est pas là pour impressionner, mais pour être efficace.  
Chaque choix visuel vise à rendre l’expérience fluide, claire et agréable, même sur de longues sessions.

| Pilier | Description |
| :--- | :--- |
| Direction artistique | Une identité visuelle cohérente et lisible |
| Animations | Des transitions discrètes qui guident l’utilisateur |
| Iconographie | Pictogrammes Material Design, simples et universels |
| Mode sombre | Natif et automatique pour un meilleur confort visuel |

<div align="center">
  <img src="assets/misc/4.png" alt="Mode sombre" width="80%">
  <p><i>Mode sombre natif, activé automatiquement</i></p>
</div>

Ticket s’adapte à tous les formats pour rester utilisable partout, sans compromis.

<div align="center">
<table>
  <tr>
    <td align="center" width="50%">
      <strong>Version ordinateur</strong>
    </td>
    <td align="center" width="50%">
      <strong>Version mobile</strong>
    </td>
  </tr>
  <tr>
    <td align="center">
      <img src="assets/misc/5.png" alt="Interface desktop" width="100%">
    </td>
    <td align="center">
      <img src="assets/misc/6.png" alt="Interface mobile" width="100%">
    </td>
  </tr>
</table>
</div>

---

## Sécurité et respect de la vie privée

<div align="center">

### Des engagements clairs, sans compromis

</div>

La confidentialité n’est pas une option. Ticket applique des standards de sécurité élevés dès la conception.

| Engagement | Détails techniques |
| :--- | :--- |
| Rétention locale | Suppression immédiate quand le professeur quitte la salle ; si l’onglet est fermé directement, nettoyage après **3 heures** d’inactivité à la prochaine ouverture (`IndexedDB`) |
| Chiffrement | Fichiers chiffrés (`PBKDF2` + `AES-GCM 256`) en transit et dans l’`IndexedDB` ; échanges chiffrés en transit (DTLS en WebRTC direct, `AES-GCM 256` + topics hachés `SHA-256` sur le relais WSS UE). L’état de la salle (tickets, noms, CSV) reste en local dans le navigateur du professeur |
| Zéro backend dédié | Le navigateur du professeur héberge la salle. Des services tiers techniques servent uniquement à la mise en relation : signaling `PeerJS` (`0.peerjs.com`), STUN (`Google` / `Cloudflare`) et, en secours, un broker WSS européen sans rétention (`broker.hivemq.com` Francfort, `test.mosquitto.org` France) |
| Vie privée & RGPD | Aucune donnée stockée sur un serveur central ni exploitée commercialement ; les services réseau tiers ci-dessus voient les IP de connexion sans DPA dédié (`window.TICKET_RELAY_BROKERS` permet d’utiliser un broker privé) |

---

## Fonctionnalités

### Une logique simple, des détails bien pensés

- **Filtrage intelligent des tickets**  
- **Tickets colorés** pour une identification rapide et visuelle

### Modération locale (2 couches)

- **Couche 1 — Filtrage instantané local** basé sur une liste de mots interdits (`assets/filter.json`)  
- **Couche 2 — IA locale optionnelle dans le navigateur (Transformers.js)** : modèle `onnx-community/distilbert-multilingual-toxicity-classifier-ONNX` (quantifié `q8`, ~130 Mo mis en cache dans le navigateur), exécuté dans un Web Worker uniquement sur le poste du professeur  
- **Vérification des participants** par liste **CSV** importée localement chez le professeur (jamais diffusée aux élèves)

### Partage et administration P2P

- **50 Mo max par fichier** et **1,5 Go de stockage local (`IndexedDB`)** dans le navigateur du professeur (suppression automatique après **3 heures** d'inactivité)
- **Téléchargement en direct (Live Download)** : synchronisation automatique dans un dossier local via l'API `File System Access` (ou téléchargement navigateur automatique en repli)
- **Alertes de fichiers non téléchargés** : bannière d'avertissement en salle, confirmation avant fermeture/déconnexion (`beforeunload` et modale de sortie) et **export `.zip` en un clic** (`JSZip`)
- **Gestion des membres** : suivi des élèves connectés, liste des absents (CSV) et des bannis, recherche, **Ping** (alerte plein écran clignotante + carillon), **Kick** et **Ban / Débannir**
- **Transferts P2P chiffrés (WebRTC)** par morceaux avec vérification d'intégrité, directement entre l'élève et le professeur
- **Contrôle avancé** : limitation des tickets, identification obligatoire, gestion des liens et QR-Codes d'invitation (`QRCodeStyling`)

<br>
---

## Architecture technique

### Stack technologique

L’infrastructure repose sur des technologies éprouvées, simples à maintenir et performantes.

<br/>

<div align="center">

<table>
<tr>
<td align="center" width="96">
<img src="https://skillicons.dev/icons?i=html" width="48" height="48" alt="HTML5" />
<br/>HTML5
</td>
<td align="center" width="96">
<img src="https://skillicons.dev/icons?i=css" width="48" height="48" alt="CSS3" />
<br/>CSS3
</td>
<td align="center" width="96">
<img src="https://skillicons.dev/icons?i=js" width="48" height="48" alt="JavaScript" />
<br/>JavaScript
</td>
<td align="center" width="96">
<img src="https://skillicons.dev/icons?i=github" width="48" height="48" alt="GitHub" />
<br/>GitHub
</td>
</tr>
</table>

<br/>

**Hébergement** • 100% Statique (GitHub Pages ou tout serveur HTTP) • Zéro backend requis  
**P2P & Stockage** • WebRTC (`PeerJS`, topologie étoile) • Repli relais WSS UE (`MQTT` chiffré E2EE) • `IndexedDB` • Web Crypto API (`AES-GCM 256` & `PBKDF2`)  
**IA & Utilitaires** • `Transformers.js` (Web Worker local) • `JSZip` • `QRCodeStyling`

</div>

<br/>

### Flux de données

<div align="center">
  <img src="assets/misc/15.png" alt="Flux de données" width="80%">
  <br>
</div>

---

## Lancement en local & Mises à jour

### Lancer l'application localement

L'application étant 100% statique, aucun build ni serveur backend n'est nécessaire. Un serveur HTTP local est toutefois **requis** (le protocole `file://` bloque `Web Crypto API`, les Web Workers ES modules, `fetch` et `IndexedDB`) :

```bash
# Option 1 : Python
python3 -m http.server 8080

# Option 2 : Node.js (npx)
npx serve .
```

Ouvrez ensuite `http://localhost:8080` (ou `https://` en production).

### Workflow de mise à jour GitHub

Les notes de version affichées dans la modale **Changelogs** (`index.html` et `index-phone.html`) sont synchronisées automatiquement via GitHub :

- **Fichier `updates.json`** : regroupe les versions historiques et les **GitHub Releases** publiées (chargé via `assets/js/updates.js` depuis `raw.githubusercontent.com`, avec repli local `./updates.json` puis cache `localStorage` de 10 min sur l'API GitHub).
- **Workflow `.github/workflows/updates.yml`** : se déclenche automatiquement sur les événements `release` (`published`, `edited`, `deleted`) ou manuellement via `workflow_dispatch` pour créer/mettre à jour une release et régénérer `updates.json`.
