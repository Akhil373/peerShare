async function handleShare(request) {
    const formData = await request.formData();
    const files = formData.getAll('shared_file');

    await cleanPreviousFiles();

    if (files.length === 0) {
        console.log('file not received');
        return Response.redirect('/?shared=true', 303);
    }

    try {
        await storeSharedFile(files);
        console.log('Received files:', files);
        return Response.redirect('/?shared=true', 303);
    } catch (err) {
        console.error('Failed to store shared files:', err);
        return new Response(
            `<!doctype html>
         <html>
           <body style="font-family: system-ui; padding: 2rem">
             <h2>Couldn't save the shared file</h2>
             <p>Please go back and try sharing again.</p>
             <p><a href="/">Open PeerShare</a></p>
           </body>
         </html>`,
            {
                status: 500,
                headers: { 'Content-Type': 'text/html; charset=utf-8' },
            },
        );
    }
}

function openDb() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open('peershare', 1);
        req.onupgradeneeded = () =>
            req.result.createObjectStore('shared_files');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

async function cleanPreviousFiles() {
    let db;
    try {
        db = await openDb();
        const tx = db.transaction('shared_files', 'readwrite');
        const store = tx.objectStore('shared_files');
        const entry = await new Promise((res) => {
            const req = store.get('pending');
            req.onsuccess = () => res(req.result);
            req.onerror = () => res(null);
        });

        if (entry && Date.now() - entry.timestamp > 5 * 60 * 1000) {
            console.log('cleaning up previous files...');
            store.delete('pending');
        }
        await transactionDone(tx);
    } catch (err) {
        console.error('Unable to clean up IDB:', err);
    } finally {
        db?.close();
    }
}

function transactionDone(tx) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const settle = (err) => {
            if (settled) return;
            settled = true;

            if (err) reject(err);
            else resolve();
        };

        tx.oncomplete = () => {
            settle();
        };

        tx.onerror = (event) => {
            const err =
                tx.error ||
                (event && event.target && event.target.error) ||
                new Error('IndexedDB transaction failed.');
            settle(err);
        };

        tx.onabort = () => {
            settle(tx.error || new Error('IndexedDB transaction failed.'));
        };
    });
}

async function storeSharedFile(files) {
    const db = await openDb();
    try {
        const tx = db.transaction('shared_files', 'readwrite');
        tx.objectStore('shared_files').put(
            { files, timestamp: Date.now() },
            'pending',
        );
        await transactionDone(tx);
    } finally {
        db.close();
    }
}

self.addEventListener('fetch', (event) => {
    const url = new URL(event.request.url);

    if (event.request.method === 'POST' && url.pathname === '/share-target/') {
        event.respondWith(handleShare(event.request));
    }
});

self.addEventListener('activate', (event) => {
    event.waitUntil(cleanPreviousFiles());
});
