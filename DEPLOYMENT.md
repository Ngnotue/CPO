# Déploiement CPO

## Hébergement actuel et domaine

Le site CPO est actuellement déployé sur son domaine temporaire Hostinger depuis la branche `main` du dépôt `Ngnotue/CPO`. La racine de l'application est le dépôt entier (`.`), le point d'entrée est `cpo_backend/server.js`, avec Node.js 22 et npm.

Le domaine communiqué pour le collège est `cpo.org`, mais il affiche actuellement un site tiers (« Chief Payroll Officers ») et n'apparaît pas dans le compte Hostinger consulté. Sa propriété et sa disponibilité doivent être vérifiées avant toute modification. Ne pas modifier son DNS ni ses serveurs de noms sans vérification et accord explicite. Une fois le domaine officiel confirmé et configuré avec HTTPS, définir l'URL correspondante dans `APP_URL` sur l'hébergeur.

## Variables d'environnement

Dans l’environnement de production, configurer :

```env
PORT=8000
APP_URL=https://votre-domaine-confirme.example
CONTACT_RECIPIENT=nnoguem@gmail.com
SMTP_HOST=smtp.gmail.com
SMTP_PORT=465
SMTP_SECURE=true
SMTP_TLS_REJECT_UNAUTHORIZED=true
SMTP_USER=your-sender@gmail.com
SMTP_PASSWORD=your-app-password
```

L'exemple décrit une configuration SMTP. Pour utiliser Brevo ou Supabase, voir les variables documentées dans `cpo_backend/.env.example`. Ne jamais placer de secrets dans le dépôt.

## Déploiement sur Render

1. Créer un service Web Node.js sur Render.
2. Connecter ce dépôt ou le fork du projet.
3. Définir le dossier racine du service.
4. Ajouter les variables d’environnement ci-dessus.
5. Utiliser la commande :

```bash
cd cpo_backend && npm install && npm start
```

## Vérification après mise en ligne

- Ouvrir `https://votre-domaine.com`
- Vérifier que la page d’accueil s’affiche correctement.
- Vérifier le formulaire de contact.
- Vérifier `/api/health` pour confirmer le service backend.

## Checklist client

- [ ] Domaine acheté et pointé vers l'hébergeur
- [ ] Variables SMTP configurées
- [ ] Adresse de contact réelle validée
- [ ] Formulaire de contact testé depuis la vraie URL
- [ ] Page d’accueil finalisée et validée par le client
