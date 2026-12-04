# 検証用 Asterisk（PJSIP / WebSocket / DTLS-SRTP / ARI）
FROM alpine:3.24
RUN apk add --no-cache asterisk asterisk-srtp asterisk-opus \
      asterisk-sounds-en asterisk-sounds-moh asterisk-sample-config tini \
 && mkdir -p /tmp/sample && cp -a /etc/asterisk/. /tmp/sample/ && rm -rf /etc/asterisk/* \
 && for f in indications.conf features.conf cdr.conf cel.conf ccss.conf acl.conf udptl.conf pjproject.conf; do \
      cp /tmp/sample/$f /etc/asterisk/; done \
 && rm -rf /tmp/sample
COPY conf/ /etc/asterisk/
RUN mkdir -p /var/lib/asterisk/keys && chown -R asterisk:asterisk /etc/asterisk /var/lib/asterisk /var/spool/asterisk /var/log/asterisk /var/run/asterisk && chmod 644 /etc/asterisk/*
# 5060/udp: SIP(UDP), 8088/tcp: HTTP(WebSocket SIP と ARI), 10000-10049/udp: RTP
EXPOSE 5060/udp 8088/tcp 10000-10049/udp
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["asterisk", "-f", "-vvv", "-U", "asterisk", "-G", "asterisk"]
