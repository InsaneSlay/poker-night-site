# All In

A simple site to make poker nights easier.

- The host / bank enters their name and creates a room.
- They send the invite link to everyone playing.
- Players open the link, enter their name, and land in a lobby showing the host / bank and every player.

Hosted on GitHub Pages. There's no backend: the host's browser runs the room and players connect to it peer-to-peer (via [PeerJS](https://peerjs.com)), so **the host needs to keep the page open** while people join.

## Run locally

It's plain HTML/CSS/JS — open `index.html` or serve the folder:

```
npx serve .
```
