docker stop proxyroute
docker rm proxyroute
docker build -t proxyroute .
docker run -d --name proxyroute -p 20128:20128 --env-file .env -v proxyroute-data:/app/data proxyroute